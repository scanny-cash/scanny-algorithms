"""Train, reload and query the model with the same decision-time snapshot."""

import asyncio
import json
import os
import sqlite3
from datetime import UTC, datetime, timedelta

import httpx
import pandas as pd
import pytest

import serve
from features import decision_features, signal_to_row
from pull_dataset import enrich_with_private_decisions
from train import train


def test_cached_jev_matches_authenticated_inference(tmp_path, monkeypatch):
    start = datetime(2026, 1, 1, tzinfo=UTC)
    signal = {
        "callId": 100, "calledAt": (start + timedelta(days=99)).isoformat(),
        "mint": "fixture", "isFirstCall": True, "thesisText": "Fixture thesis",
        "scan": {
            "priceUsd": 0.002, "marketCapUsd": 120000, "liquidityUsd": 40000,
            "volume5mUsd": 15000, "volume1hUsd": 30000, "volume6hUsd": 70000,
            "volume24hUsd": 160000, "priceChange5m": 1, "priceChange1h": 5,
            "priceChange6h": 8, "priceChange24h": 12, "buys24h": 150, "sells24h": 50,
            "top10HolderPct": 15, "riskScore": 3, "riskFlags": [], "isPumpFun": True,
            "mintAuthorityRevoked": True, "freezeAuthorityRevoked": True, "lpBurnedPct": 100,
            "webacy": {"holderCount": 210, "sniperPct": 2, "bundlerPct": 3, "devPct": 1},
        },
        "caller": {"certifiedAtCall": True, "priorCalls": 10, "priorHits": 6,
                   "priorHitRate": 0.6, "priorAvgAth": 2, "prior7dCalls": 2, "prior7dHitRate": 0.5},
        "smartMoney": {"walletsInMint5m": 1, "walletsInMint1h": 2, "netSol1h": 2},
    }
    jev = {"catalyst": 1, "freshness": 0.5, "contradiction": 0.1}
    rows = []
    for i in range(100):
        at = start + timedelta(days=i)
        rows.append({
            **signal_to_row(signal), "record_type": "call", "call_id": i + 1,
            "called_at": at.isoformat(), "mint": "fixture", "action_taken": i % 2,
            "outcome_24h_captured_at": (at + timedelta(hours=24, minutes=1)).isoformat(),
            "pair_dead_1h": 1 - i % 2, "ath_24h_multiplier": 2.5 if i % 2 else 1,
            "ret_24h_mult": 2 if i % 2 else 0, "jev_catalyst": i % 2,
            "jev_freshness": 0.5, "jev_contradiction": 0.1,
        })
    # Later public history backfills must not replace the previously signed snapshot.
    rows[-1].update(caller_prior_hits=99, caller_prior_avg_ath=500, fresh_wallet_pct=3)
    with sqlite3.connect(":memory:") as db:
        db.executescript("""
            CREATE TABLE signals(call_id INTEGER,body TEXT,state TEXT);
            CREATE TABLE jev_cache(call_id INTEGER,judgment_json TEXT);
            CREATE TABLE human_decisions(id INTEGER,call_id INTEGER,action TEXT,
                decided_at TEXT,rationale TEXT,recorded_at TEXT);
        """)
        db.execute("INSERT INTO signals VALUES (100,?,'processed')", (json.dumps(signal),))
        db.execute("INSERT INTO jev_cache VALUES (100,?)", (json.dumps(jev),))
        enrich_with_private_decisions(rows[-1:], db)
    payload = {**signal, "jev": jev}
    offline = decision_features(pd.DataFrame([rows[-1]]))
    online = decision_features(pd.DataFrame([signal_to_row(payload)]))
    pd.testing.assert_frame_equal(offline, online)
    assert offline.loc[0, "caller_prior_hits"] == 6
    assert offline.loc[0, "jev_catalyst"] == 1

    path = tmp_path / "decisions.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    include_v2 = os.getenv("SCANNY_TEST_TABPFN") == "1"
    monkeypatch.setenv("MODEL_HIT_BACKEND", "catboost")
    train(path, tmp_path, use_tabpfn=include_v2)
    bundle = serve.load_bundle(tmp_path)
    monkeypatch.setattr(serve, "_bundle", None)
    monkeypatch.setenv("MODEL_DIR", str(tmp_path))
    monkeypatch.setenv("MODEL_INFERENCE_TOKEN", "fixture")

    async def query():
        transport = httpx.ASGITransport(app=serve.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            assert (await client.post("/score", json=payload)).status_code == 401
            client.headers["Authorization"] = "Bearer fixture"
            response = await client.post("/score", json=payload)
            assert response.status_code == 200
            result = response.json()
            changed = {**payload, "ath_multiplier": 900, "realized_pnl_sol": -5, "action_taken": 0}
            assert (await client.post("/score", json=changed)).json() == result
            assert (await client.post("/score", json={})).status_code == 400
            return result

    result = asyncio.run(query())
    assert result["modelVersion"] == bundle["manifest"]["model_version"]
    assert result["hitProbability"] == pytest.approx(bundle["hit"].predict_proba(offline)[0, 1])
    assert result["rugProbability"] == pytest.approx(bundle["rug"].predict_proba(offline)[0, 1])
    assert result["expectedReturn"] == pytest.approx(bundle["return"].predict(offline)[0])
    if include_v2:
        monkeypatch.setenv("MODEL_HIT_BACKEND", "tabpfn_v2")
        monkeypatch.setattr(serve, "_bundle", None)
        v2 = asyncio.run(query())
        assert v2["modelVersion"].endswith("-tabpfn-v2")
        assert 0 <= v2["hitProbability"] <= 1
        assert v2["rugProbability"] == result["rugProbability"]
        assert v2["expectedReturn"] == result["expectedReturn"]
