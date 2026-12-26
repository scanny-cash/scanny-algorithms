"""Fetch the private Scanny dataset in bounded chronological windows."""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlencode, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from features import signal_to_row


class RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Dataset endpoint must not redirect")


def label_wallets(rows: list[dict], manual: str, bot: str) -> None:
    humans = {key.strip() for key in manual.split(",") if key.strip()}
    bots = {key.strip() for key in bot.split(",") if key.strip()}
    if humans & bots:
        raise ValueError("Manual and bot wallets must be distinct")
    for row in rows:
        wallets = set((row.get("matched_wallet_addresses") or row.get("wallet_address") or "").split(","))
        row["manual_action"] = int(bool(humans & wallets)) if humans else None
        row["bot_action"] = int(bool(bots & wallets)) if bots else None


def fetch_window(base_url: str, token: str, since: datetime, until: datetime,
                 endpoint: str = "dataset") -> list[dict]:
    parsed = urlparse(base_url)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"}):
        raise ValueError("Scanny API must use HTTPS or local HTTP")
    if not token or len(token) < 32:
        raise ValueError("TRADING_DATASET_EXPORT_TOKEN must be at least 32 characters")
    if endpoint not in {"dataset", "exit-quotes", "reward-positions"}:
        raise ValueError("Unsupported dataset endpoint")
    span = until - since
    if endpoint in {"exit-quotes", "reward-positions"} and span > timedelta(days=7):
        middle = since + span / 2
        left_until = middle if endpoint == "reward-positions" else middle - timedelta(milliseconds=1)
        return fetch_window(base_url, token, since, left_until, endpoint) + \
            fetch_window(base_url, token, middle, until, endpoint)
    params = urlencode({"format": "jsonl", "includeUncalled": "true", "limit": "10000",
                        "since": since.isoformat(), "until": until.isoformat()})
    url = f"{base_url.rstrip('/')}/api/admin/trading/{endpoint}?{params}"
    request = Request(url, headers={"Authorization": f"Bearer {token}", "Accept": "application/x-ndjson"})
    with build_opener(RejectRedirect).open(request, timeout=30) as response:
        rows = [json.loads(line) for line in response if line.strip()]
    if len(rows) >= 10000:
        if span <= timedelta(seconds=1):
            raise ValueError("Dataset window still exceeds 10,000 rows at one-second resolution")
        middle = since + span / 2
        left_until = middle if endpoint == "reward-positions" else middle - timedelta(milliseconds=1)
        return fetch_window(base_url, token, since, left_until, endpoint) + \
            fetch_window(base_url, token, middle, until, endpoint)
    return rows


def enrich_with_private_decisions(rows: list[dict], connection: sqlite3.Connection) -> None:
    # Replay exactly the signed inputs, even if later history backfills change an aggregate.
    by_id = {row["call_id"]: row for row in rows if row.get("call_id") is not None}
    tables = {name for name, in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "signals" in tables:
        for key, body in connection.execute("SELECT call_id,body FROM signals WHERE state='processed'"):
            if key not in by_id:
                continue
            signal = json.loads(body)
            row = by_id[key]
            if signal["mint"] != row["mint"] or signal["callId"] != key or (
                    datetime.fromisoformat(signal["calledAt"]) != datetime.fromisoformat(row["called_at"])):
                raise ValueError("Private decision database does not match this dataset")
            row.update(signal_to_row(signal))
            row["fresh_wallet_pct"] = None
    # These are outcome columns for the report only. Never feed either ledger into the model.
    if "desk_paper" in tables:
        for key, mint, value in connection.execute(
            "SELECT call_id, mint, value_usd FROM desk_paper WHERE state='closed'"
        ):
            if key in by_id and by_id[key]["mint"] == mint:
                by_id[key]["desk_paper_pnl_usd"] = value - 50
    if "paper_positions" in tables:
        for key, mint, pnl in connection.execute(
            "SELECT call_id, mint, realized_sol FROM paper_positions WHERE status='closed'"
        ):
            if key in by_id and by_id[key]["mint"] == mint:
                by_id[key]["picker_paper_pnl_sol"] = pnl
    judgments = {call_id: json.loads(value) for call_id, value in
                 connection.execute("SELECT call_id,judgment_json FROM jev_cache")}
    decisions: dict[int, list[tuple]] = {}
    for call_id, action, decided_at, rationale, recorded_at in connection.execute(
        "SELECT call_id,action,decided_at,rationale,recorded_at FROM human_decisions ORDER BY recorded_at,id"
    ):
        decisions.setdefault(call_id, []).append((action, decided_at, rationale, recorded_at))
    for row in rows:
        call_id = row.get("call_id")
        judgment = judgments.get(call_id, {})
        row.update(jev_catalyst=judgment.get("catalyst"),
                   jev_freshness=judgment.get("freshness"),
                   jev_contradiction=judgment.get("contradiction"))
        history = decisions.get(call_id, [])
        first = history[0] if history else None
        row.update(human_decision_count=len(history),
                   human_first_action=first[0] if first else None,
                   human_first_decided_at=first[1] if first else None,
                   human_first_recorded_at=first[3] if first else None,
                   human_last_action=history[-1][0] if history else None)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--since", required=True, help="UTC ISO date or timestamp")
    parser.add_argument("--until", required=True, help="UTC ISO date or timestamp")
    parser.add_argument("--output", default="data/scanny-dataset.jsonl")
    parser.add_argument("--exit-output", help="Optional exit quote trail JSONL output")
    parser.add_argument("--reward-output", help="Optional closed position JSONL for reward review")
    parser.add_argument("--trader-db", help="Optional private SQLite DB for Jev and explicit human decisions")
    args = parser.parse_args()
    since = datetime.fromisoformat(args.since)
    until = datetime.fromisoformat(args.until)
    since = since.replace(tzinfo=UTC) if since.tzinfo is None else since.astimezone(UTC)
    until = until.replace(tzinfo=UTC) if until.tzinfo is None else until.astimezone(UTC)
    if until <= since:
        raise ValueError("until must follow since")
    rows = fetch_window(os.environ["SCANNY_API_BASE_URL"], os.environ["TRADING_DATASET_EXPORT_TOKEN"], since, until)
    label_wallets(rows, os.getenv("TRADING_MANUAL_WALLET_ADDRESSES", ""),
                  os.getenv("TRADING_BOT_WALLET_ADDRESSES", ""))
    if args.trader_db:
        with sqlite3.connect(Path(args.trader_db).resolve().as_uri() + "?mode=ro", uri=True) as connection:
            enrich_with_private_decisions(rows, connection)
    deduped = {(row["record_type"], row.get("call_id"), row["mint"], row["called_at"],
                row.get("wallet_address")): row for row in rows}
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in deduped.values()))
    print(f"Wrote {len(deduped)} decision rows to {path}")
    if args.exit_output:
        quotes = fetch_window(os.environ["SCANNY_API_BASE_URL"],
                              os.environ["TRADING_DATASET_EXPORT_TOKEN"], since, until, "exit-quotes")
        unique_quotes = {quote["quote_id"]: quote for quote in quotes}
        exit_path = Path(args.exit_output)
        exit_path.parent.mkdir(parents=True, exist_ok=True)
        exit_path.write_text("".join(json.dumps(quote, separators=(",", ":")) + "\n"
                                     for quote in unique_quotes.values()))
        print(f"Wrote {len(unique_quotes)} position quotes to {exit_path}")
    if args.reward_output:
        positions = fetch_window(os.environ["SCANNY_API_BASE_URL"],
                                 os.environ["TRADING_DATASET_EXPORT_TOKEN"], since, until,
                                 "reward-positions")
        unique_positions = {(p["wallet_address"], p["mint"], p["position_first_buy_at"]): p
                            for p in positions}
        reward_path = Path(args.reward_output)
        reward_path.parent.mkdir(parents=True, exist_ok=True)
        reward_path.write_text("".join(json.dumps(p, separators=(",", ":")) + "\n"
                                       for p in unique_positions.values()))
        print(f"Wrote {len(unique_positions)} closed positions to {reward_path}")


if __name__ == "__main__":
    main()
