"""Train an exit timing model from observed quotes and later 24h call peaks.

ATH is a retrospective label only. Every model feature is known at the quote time.
Each call stays in one chronological split, with a 24h label embargo.
"""

from __future__ import annotations

import argparse
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
from catboost import CatBoostClassifier
from sklearn.metrics import average_precision_score, brier_score_loss

from features import settled_snapshots

EXIT_FEATURES = ("multiple_now", "peak_so_far", "drawdown_from_peak",
                 "liquidity_change", "age_minutes", "return_5m")
EXIT_FORBIDDEN = {"ath_multiplier", "outcome_24h_captured_at", "ath_24h_multiplier", "ath_observed_at", "near_eventual_ath",
                  "future_max_multiple", "closed_at", "call_id", "wallet_address"}
assert not set(EXIT_FEATURES) & EXIT_FORBIDDEN


def read_jsonl(path: Path) -> pd.DataFrame:
    return pd.DataFrame(json.loads(line) for line in path.read_text().splitlines() if line.strip())


def build_exit_rows(calls: pd.DataFrame, quotes: pd.DataFrame) -> pd.DataFrame:
    """Build one row per quote, using only earlier quotes for its features."""
    if calls.empty or quotes.empty:
        raise ValueError("Need settled calls and position quote observations")
    calls = settled_snapshots(calls)
    required_calls = {"call_id", "called_at", "entry_price_usd", "ath_24h_multiplier", "ret_24h_mult"}
    required_quotes = {"call_id", "wallet_address", "mint", "position_first_buy_at",
                       "captured_at", "price_usd", "liquidity_usd", "first_buy_price_usd"}
    if required_calls - set(calls) or required_quotes - set(quotes):
        raise ValueError("Exit dataset is missing required columns")
    mature = calls.loc[(calls["record_type"] == "call") & calls["ret_24h_mult"].notna() &
                       calls["ath_24h_multiplier"].notna() & (calls["entry_price_usd"] > 0),
                       ["call_id", "called_at", "entry_price_usd", "ath_24h_multiplier", "outcome_24h_captured_at"]]
    frame = quotes.merge(mature, on="call_id", how="inner", validate="many_to_one")
    for name in ("captured_at", "position_first_buy_at", "called_at"):
        frame[name] = pd.to_datetime(frame[name], utc=True)
    frame = frame.loc[(frame["price_usd"] > 0) & (frame["liquidity_usd"] >= 0) &
                      (frame["first_buy_price_usd"] > 0) &
                      (frame["captured_at"] >= frame["position_first_buy_at"]) &
                      (frame["captured_at"] <= frame["called_at"] + timedelta(hours=24))].copy()
    frame = frame.sort_values(["call_id", "wallet_address", "position_first_buy_at", "captured_at"],
                              kind="stable").reset_index(drop=True)
    if frame.empty:
        raise ValueError("No mature quote sequences with valid entry prices")
    pieces = []
    for _, part in frame.groupby(["call_id", "wallet_address", "position_first_buy_at"], sort=False):
        part = part.copy()
        part["multiple_now"] = part["price_usd"] / part["first_buy_price_usd"]
        part["peak_so_far"] = part["multiple_now"].cummax()
        part["drawdown_from_peak"] = part["multiple_now"] / part["peak_so_far"] - 1
        part["liquidity_change"] = part["liquidity_usd"] / max(float(part["liquidity_usd"].iloc[0]), 1) - 1
        part["age_minutes"] = (part["captured_at"] - part["position_first_buy_at"]).dt.total_seconds() / 60
        prior = pd.merge_asof(part[["captured_at"]].assign(lookback=part["captured_at"] - timedelta(minutes=5)),
                              part[["captured_at", "price_usd"]].rename(columns={"captured_at": "prior_at",
                                                                           "price_usd": "prior_price"}),
                              left_on="lookback", right_on="prior_at", direction="backward")
        part["return_5m"] = part["price_usd"].to_numpy() / prior["prior_price"].to_numpy() - 1
        # This label is deliberately constructed after the trajectory is complete.
        call_multiple = part["price_usd"] / part["entry_price_usd"]
        part["near_eventual_ath"] = (call_multiple >= 0.85 * part["ath_24h_multiplier"]).astype(int)
        pieces.append(part)
    return pd.concat(pieces, ignore_index=True)


def split_exit_rows(frame: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    calls = frame[["call_id", "called_at"]].drop_duplicates().sort_values(["called_at", "call_id"])
    if len(calls) < 50:
        raise ValueError("Need at least 50 mature calls with quote histories")
    val_at = calls.iloc[int(len(calls) * 0.6)]["called_at"]
    test_at = calls.iloc[int(len(calls) * 0.8)]["called_at"]
    available = frame["outcome_24h_captured_at"]
    train = frame.loc[available < val_at].copy()
    val = frame.loc[(frame["called_at"] >= val_at) &
                    (available < test_at)].copy()
    test = frame.loc[frame["called_at"] >= test_at].copy()
    if min(train["call_id"].nunique(), val["call_id"].nunique(), test["call_id"].nunique()) < 10:
        raise ValueError("Not enough calls after chronological exit split")
    return train, val, test


def exit_features(rows: pd.DataFrame) -> pd.DataFrame:
    return rows.loc[:, EXIT_FEATURES].astype("float64").replace([np.inf, -np.inf], np.nan)


def train_exit(calls_path: Path, quotes_path: Path, output: Path) -> dict:
    rows = build_exit_rows(read_jsonl(calls_path), read_jsonl(quotes_path))
    train, val, test = split_exit_rows(rows)
    y_train = train["near_eventual_ath"].to_numpy(dtype=int)
    if len(set(y_train)) < 2:
        raise ValueError("Exit training split needs both peak and non-peak examples")
    model = CatBoostClassifier(iterations=200, depth=4, learning_rate=0.05,
                               loss_function="Logloss", verbose=False,
                               allow_writing_files=False, thread_count=2)
    model.fit(exit_features(train), y_train,
              eval_set=(exit_features(val), val["near_eventual_ath"].to_numpy(dtype=int)),
              early_stopping_rounds=25)
    output.mkdir(parents=True, exist_ok=True)
    model.save_model(str(output / "exit_peak.cbm"))
    y_test = test["near_eventual_ath"].to_numpy(dtype=int)
    probability = model.predict_proba(exit_features(test))[:, 1]
    k = max(1, int(len(test) * 0.1))
    top = np.argsort(probability)[-k:]
    report = {
        "target": "quote within 15% of eventual observed 24h ATH",
        "calls": {"train": int(train["call_id"].nunique()), "validation": int(val["call_id"].nunique()),
                  "test": int(test["call_id"].nunique())},
        "quotes": {"train": len(train), "validation": len(val), "test": len(test)},
        "precision_at_10pct": float(y_test[top].mean()),
        "average_precision": float(average_precision_score(y_test, probability)),
        "brier_score": float(brier_score_loss(y_test, probability)),
        "feature_importance": dict(zip(EXIT_FEATURES, map(float, model.feature_importances_), strict=True)),
        "test_prevalence": float(y_test.mean()),
    }
    (output / "exit_report.json").write_text(json.dumps(report, indent=2))
    (output / "exit_manifest.json").write_text(json.dumps({
        "model_version": datetime.now(UTC).strftime("scanny-exit-%Y%m%dT%H%M%SZ"),
        "features": list(EXIT_FEATURES), "report": report,
    }, indent=2))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--calls", required=True)
    parser.add_argument("--quotes", required=True)
    parser.add_argument("--output", default="data/models")
    args = parser.parse_args()
    print(json.dumps(train_exit(Path(args.calls), Path(args.quotes), Path(args.output)), indent=2))
