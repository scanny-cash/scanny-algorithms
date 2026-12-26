"""Read-only, provisional caller attribution for accepted closed SOL trades.

This report is accounting evidence, not a payout instruction. No wallet or signer is used.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
from pathlib import Path


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def timestamp(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("Timestamps must include a UTC offset")
    return parsed


def decisions_from_db(path: Path) -> dict[int, list[dict]]:
    with sqlite3.connect(f"file:{path}?mode=ro", uri=True) as db:
        rows = db.execute("SELECT call_id,action,decided_at,recorded_at "
                          "FROM human_decisions ORDER BY recorded_at,id").fetchall()
    decisions: dict[int, list[dict]] = defaultdict(list)
    for call_id, action, decided_at, recorded_at in rows:
        decisions[call_id].append({"action": action, "decided_at": decided_at,
                                   "recorded_at": recorded_at})
    return decisions


def reward_report(calls: list[dict], positions: list[dict],
                  decisions: dict[int, list[dict]]) -> dict:
    call_by_id: dict[int, dict] = {}
    for call in calls:
        if call.get("record_type") != "call" or call.get("call_id") is None:
            continue
        call_id = int(call["call_id"])
        if call_id in call_by_id:
            raise ValueError(f"Duplicate call ID {call_id}")
        call_by_id[call_id] = call

    quality = defaultdict(lambda: {"mature_calls": 0, "hits_1_5x": 0, "dead_24h": 0})
    for call in call_by_id.values():
        if not call.get("caller_certified_at_call") or not call.get("caller_id"):
            continue
        if call.get("ret_24h_mult") is None or call.get("pair_dead_24h") is None:
            continue
        item = quality[str(call["caller_id"])]
        item["mature_calls"] += 1
        item["hits_1_5x"] += int(Decimal(str(call["ret_24h_mult"])) >= Decimal("1.5"))
        item["dead_24h"] += int(bool(call["pair_dead_24h"]))

    bag_net = Decimal(0)
    by_caller = defaultdict(lambda: {"settled_trades": 0, "net_sol": Decimal(0)})
    excluded = defaultdict(int)
    seen = set()
    attributed_call_ids = set()
    for position in sorted(positions, key=lambda p: p.get("position_first_buy_at", "")):
        key = (position.get("wallet_address"), position.get("mint"),
               position.get("position_first_buy_at"))
        if key in seen:
            raise ValueError(f"Duplicate position {key}")
        seen.add(key)
        if position.get("status") != "closed" or not position.get("closed_at"):
            excluded["not_closed"] += 1
            continue
        call = call_by_id.get(position.get("call_id"))
        if not call or call.get("mint") != position.get("mint"):
            excluded["missing_or_mismatched_call"] += 1
            continue
        if int(call["call_id"]) in attributed_call_ids:
            excluded["subsequent_position_for_call"] += 1
            continue
        buy_at = timestamp(position["position_first_buy_at"])
        eligible_decisions = [d for d in decisions.get(int(call["call_id"]), [])
                              if timestamp(d["recorded_at"]) <= buy_at
                              and timestamp(d["decided_at"]) <= timestamp(d["recorded_at"])]
        if not eligible_decisions or eligible_decisions[-1]["action"] != "BUY":
            excluded["no_pretrade_acceptance"] += 1
            continue
        if position.get("realized_pnl_sol") is None:
            excluded["non_sol_or_incomplete_quote"] += 1
            continue
        attributed_call_ids.add(int(call["call_id"]))
        # Full buy cash outflow includes the residual dust of a position marked closed.
        net = (Decimal(str(position["total_sell_sol"]))
               - Decimal(str(position["total_buy_sol"]))
               - Decimal(str(position["total_fee_lamports"])) / Decimal(1_000_000_000))
        bag_net += net
        if not call.get("caller_certified_at_call") or not call.get("caller_id"):
            excluded["accepted_but_not_certified"] += 1
            continue
        item = by_caller[str(call["caller_id"])]
        item["settled_trades"] += 1
        item["net_sol"] += net

    positive_total = sum((max(Decimal(0), v["net_sol"]) for v in by_caller.values()), Decimal(0))
    callers = []
    for caller_id in sorted(set(by_caller) | set(quality)):
        item = by_caller[caller_id]
        q = quality[caller_id]
        net = item["net_sol"]
        callers.append({"caller_id": caller_id,
                        "settled_trades": item["settled_trades"],
                        "net_contribution_sol": str(net),
                        "signed_bag_influence_pct": str(net / bag_net * 100) if bag_net > 0 else None,
                        "positive_contribution_weight_pct": str(max(Decimal(0), net) / positive_total * 100)
                        if positive_total > 0 else None,
                        "mature_certified_calls": q["mature_calls"],
                        "hits_1_5x": q["hits_1_5x"],
                        "dead_24h": q["dead_24h"]})
    return {"status": "draft_no_payout", "accepted_closed_bag_net_sol": str(bag_net),
            "positive_caller_contribution_sol": str(positive_total),
            "callers": callers, "excluded_position_counts": dict(sorted(excluded.items())),
            "notes": ["Only recorded pretrade BUY decisions count as accepted.",
                      "Uncertified accepted trades remain in bag PnL but receive no caller share.",
                      "Losses reduce each caller's net; negative net receives zero positive weight.",
                      "Each call can attribute at most one settled position; later reentries are excluded.",
                      "The 24h call quality counts include untraded calls and are not payout gates yet.",
                      "Trade cashflows deduct recorded transaction fees; remaining dust is valued at zero.",
                      "A reward pool fraction, quality threshold, and payment approval are still required."]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--calls", required=True, type=Path)
    parser.add_argument("--positions", required=True, type=Path)
    parser.add_argument("--trader-db", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = reward_report(read_jsonl(args.calls), read_jsonl(args.positions),
                           decisions_from_db(args.trader_db))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(f"Wrote provisional reward report to {args.output}")


if __name__ == "__main__":
    main()
