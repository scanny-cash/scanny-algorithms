from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime, timedelta

import numpy as np
import pandas as pd
import pytest
from fastapi import HTTPException

import serve
from exit_train import EXIT_FEATURES, build_exit_rows, exit_features, split_exit_rows, train_exit
from features import FEATURES, FORBIDDEN, decision_features
from pull_dataset import enrich_with_private_decisions
from train import chronological_split, policy_values, read_dataset, train


def synthetic_rows(count: int = 150) -> list[dict]:
    start = datetime(2026, 1, 1, tzinfo=UTC)
    rows = []
    for i in range(count):
        hit = int(i % 4 in (0, 1))
        rug = int(i % 9 == 0)
        row = {
            "record_type": "call", "call_id": i + 1,
            "called_at": (start + timedelta(days=i)).isoformat(),
            "mint": f"fixture-mint-{i}", "caller_certified_at_call": 1,
            "ret_24h_mult": 2.3 if hit else 0.65,
            "ath_24h_multiplier": 2.5 if hit else 1.1,
            "outcome_24h_captured_at": (start + timedelta(days=i + 1, minutes=5)).isoformat(),
            "pair_dead_1h": rug, "ath_multiplier": 2.5 if hit else 1.1,
            "action_taken": int(i % 3 == 0),
            "slippage_vs_call_pct": 2 if i % 3 == 0 else None,
            "entry_price_usd": 0.001, "liquidity_usd": 20_000 + i * 100,
            "vol_5m_usd": 2_000 + i * 10,
            "caller_prior_7d_hit_rate": 0.6 + (i % 5) * 0.05,
            "risk_score": i % 20,
            "realized_pnl_sol": 1000 if i % 3 == 0 else None,
            "time_to_ath_sec": 3600 if hit else None,
        }
        rows.append(row)
    return rows


def test_feature_contract_excludes_all_outcomes_and_actions() -> None:
    assert not set(FEATURES) & FORBIDDEN
    frame = pd.DataFrame(synthetic_rows(2))
    before = decision_features(frame)
    frame["ath_multiplier"] = [1000, 2000]
    frame["realized_pnl_sol"] = [1000, -1000]
    frame["time_to_ath_sec"] = [1, 2]
    pd.testing.assert_frame_equal(before, decision_features(frame))
    assert not np.isfinite(before["jev_catalyst"]).any()


def test_explicit_human_skip_is_distinct_from_inferred_no_buy() -> None:
    rows = synthetic_rows(2)
    rows[0]["action_taken"] = 0
    rows[1]["action_taken"] = 0
    with sqlite3.connect(":memory:") as connection:
        connection.executescript("""
            CREATE TABLE jev_cache(call_id INTEGER, judgment_json TEXT);
            CREATE TABLE human_decisions(id INTEGER,call_id INTEGER,action TEXT,
                decided_at TEXT,rationale TEXT,recorded_at TEXT);
        """)
        connection.execute("INSERT INTO human_decisions VALUES (1,1,'SKIP',?,?,?)",
                           (rows[0]["called_at"], "Thin book", rows[0]["called_at"]))
        enrich_with_private_decisions(rows, connection)
    assert rows[0]["human_first_action"] == "SKIP"
    assert rows[1]["human_first_action"] is None
    assert rows[0]["action_taken"] == rows[1]["action_taken"] == 0
    assert "human_first_action" not in decision_features(pd.DataFrame(rows))


def test_chronological_split_has_embargo(tmp_path) -> None:
    path = tmp_path / "rows.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in synthetic_rows()))
    frame = read_dataset(path)
    train_rows, validation, test = chronological_split(frame)
    assert train_rows["called_at"].max() + timedelta(hours=24) < validation["called_at"].min()
    assert validation["called_at"].max() + timedelta(hours=24) < test["called_at"].min()
    shuffled = frame.sample(frac=1, random_state=1)
    with pytest.raises(ValueError, match="chronologically sorted"):
        chronological_split(shuffled)


def test_train_and_offline_evaluation(tmp_path) -> None:
    path = tmp_path / "rows.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in synthetic_rows()))
    report = train(path, tmp_path / "model")
    assert report["rows"]["test"] > 10
    assert (tmp_path / "model" / "hit.cbm").exists()
    assert (tmp_path / "model" / "rug.cbm").exists()
    assert (tmp_path / "model" / "return.cbm").exists()
    assert report["policy_values"]["ips_dr"]["status"] == "unavailable"
    frame = read_dataset(path)
    _, _, test = chronological_split(frame)
    values = policy_values(test, np.ones(len(test), dtype=int), np.ones(len(test)))
    assert "buy_everything_direct" in values


def test_exit_features_use_only_quotes_seen_by_that_time_and_split_by_call(tmp_path, monkeypatch) -> None:
    calls = synthetic_rows()
    quotes = []
    for row in calls:
        start = datetime.fromisoformat(row["called_at"])
        for minute, price in [(1, 0.001), (6, 0.0014), (11, 0.0024 if row["ath_multiplier"] > 2 else 0.0011)]:
            quotes.append({"quote_id": len(quotes) + 1, "call_id": row["call_id"],
                           "wallet_address": "manual-wallet", "mint": row["mint"],
                           "position_first_buy_at": start.isoformat(),
                           "captured_at": (start + timedelta(minutes=minute)).isoformat(),
                           "price_usd": price, "liquidity_usd": 20_000 - minute * 10,
                           "first_buy_price_usd": 0.001})
    frame = build_exit_rows(pd.DataFrame(calls), pd.DataFrame(quotes))
    first = exit_features(frame.loc[frame["call_id"] == 1].iloc[:1]).reset_index(drop=True)
    altered = pd.DataFrame(quotes)
    altered.loc[(altered["call_id"] == 1) & (altered["quote_id"] == 3), "price_usd"] = 1000
    changed = build_exit_rows(pd.DataFrame(calls), altered)
    pd.testing.assert_frame_equal(first,
                                  exit_features(changed.loc[changed["call_id"] == 1].iloc[:1]).reset_index(drop=True))
    assert "ath_multiplier" not in EXIT_FEATURES
    train, val, test = split_exit_rows(frame)
    assert not set(train["call_id"]) & set(val["call_id"])
    assert not set(val["call_id"]) & set(test["call_id"])
    assert train["called_at"].max() + timedelta(hours=24) < val["called_at"].min()
    calls_path = tmp_path / "calls.jsonl"
    quotes_path = tmp_path / "quotes.jsonl"
    calls_path.write_text("".join(json.dumps(row) + "\n" for row in calls))
    quotes_path.write_text("".join(json.dumps(row) + "\n" for row in quotes))
    report = train_exit(calls_path, quotes_path, tmp_path / "models")
    assert report["calls"]["test"] > 10
    assert (tmp_path / "models" / "exit_peak.cbm").exists()
    monkeypatch.setenv("MODEL_DIR", str(tmp_path / "models"))
    monkeypatch.setenv("MODEL_INFERENCE_TOKEN", "fixture-token")
    serve._exit_bundle = None
    feature_row = {name: float(value) if np.isfinite(value) else None
                   for name, value in exit_features(frame.iloc[:1]).iloc[0].items()}
    with pytest.raises(HTTPException) as denied:
        serve.score_exit(feature_row, authorization=None)
    assert denied.value.status_code == 401
    scored = serve.score_exit(feature_row, authorization="Bearer fixture-token")
    assert scored["recommendation"] in {"SELL", "HOLD"}


def test_delayed_outcomes_never_cross_split(tmp_path) -> None:
    rows = synthetic_rows()
    rows[88]["called_at"] = (datetime.fromisoformat(rows[90]["called_at"]) - timedelta(hours=25)).isoformat()
    rows[88]["outcome_24h_captured_at"] = rows[90]["called_at"]
    rows[87]["ath_multiplier"] = 5000
    path = tmp_path / "labels.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    frame = read_dataset(path)
    train_rows, validation, test = chronological_split(frame)
    assert train_rows["outcome_24h_captured_at"].max() < validation["called_at"].min()
    assert validation["outcome_24h_captured_at"].max() < test["called_at"].min()
    assert 89 not in train_rows["call_id"].values
    assert frame.iloc[87]["ath_24h_multiplier"] == 1.1
    assert not any("ath_24h" in name for name in decision_features(frame))
    for row in rows:
        del row["ath_24h_multiplier"]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    with pytest.raises(ValueError, match="frozen"):
        read_dataset(path)


def test_wallet_roles_fees_and_policy_overlap() -> None:
    from pull_dataset import label_wallets

    rows = synthetic_rows(2)
    rows[0].update(wallet_address="a", matched_wallet_addresses="a,b", buy_sol=0.5,
                   total_fee_lamports=5_000_000, behavior_propensity=0.5)
    rows[1].update(behavior_propensity=0.5)
    label_wallets(rows, "a", "b")
    assert rows[0]["manual_action"] == rows[0]["bot_action"] == 1
    assert rows[1]["manual_action"] == rows[1]["bot_action"] == 0
    values = policy_values(pd.DataFrame(rows), np.array([1, 0]), np.ones(2))
    assert values["manual_trades_direct"] == pytest.approx((2.3 / 1.02 - 1.01) / 2)
    assert values["observed_fee_rows"] == 1
    assert values["ips_dr"]["effective_sample_size_model"] == 2
    assert "dr_buy_everything" in values["ips_dr"]
    with pytest.raises(ValueError, match="distinct"):
        label_wallets(rows, "a", "a")


def test_model_endpoints_require_auth_even_if_token_is_unset(monkeypatch) -> None:
    monkeypatch.delenv("MODEL_INFERENCE_TOKEN", raising=False)
    for endpoint in (serve.score, serve.score_exit):
        with pytest.raises(HTTPException) as exc:
            endpoint({}, authorization=None)
        assert exc.value.status_code == 503


def test_manual_and_benchmark_results_do_not_leak_into_features() -> None:
    rows = synthetic_rows(3)
    with sqlite3.connect(":memory:") as db:
        db.executescript("""
            CREATE TABLE jev_cache(call_id INTEGER, judgment_json TEXT);
            CREATE TABLE human_decisions(id INTEGER,call_id INTEGER,action TEXT,
                decided_at TEXT,rationale TEXT,recorded_at TEXT);
            CREATE TABLE desk_paper(call_id INTEGER, mint TEXT, value_usd REAL, state TEXT);
            CREATE TABLE paper_positions(call_id INTEGER, mint TEXT, realized_sol REAL, status TEXT);
            INSERT INTO desk_paper VALUES (1,'fixture-mint-0',58.5,'closed'), (2,'fixture-mint-1',70,'open');
            INSERT INTO paper_positions VALUES (2,'fixture-mint-1',0.25,'closed'),(3,'wrong',1,'closed');
        """)
        before = decision_features(pd.DataFrame(rows))
        enrich_with_private_decisions(rows, db)
    pd.testing.assert_frame_equal(before, decision_features(pd.DataFrame(rows)))
    report = policy_values(pd.DataFrame(rows), np.ones(3), np.ones(3))
    assert report["desk_paper_pnl_usd"] == 8.5
    assert report["picker_paper_pnl_sol"] == 0.25
    assert report["desk_closed_trades"] == report["picker_closed_trades"] == 1
