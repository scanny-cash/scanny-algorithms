"""Chronological decision-model training and honest offline policy evaluation."""

from __future__ import annotations

import argparse
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
from catboost import CatBoostClassifier, CatBoostRegressor
from sklearn.metrics import average_precision_score, brier_score_loss

from features import FEATURES, decision_features, settled_snapshots


def read_dataset(path: Path) -> pd.DataFrame:
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    if not rows:
        raise ValueError("Dataset is empty")
    frame = settled_snapshots(pd.DataFrame(rows))
    required = {"record_type", "called_at", "caller_certified_at_call", "ret_24h_mult",
                "pair_dead_1h", "ath_24h_multiplier", "action_taken"}
    missing = required - set(frame)
    if missing:
        raise ValueError(f"Dataset missing required columns: {sorted(missing)}")
    frame = frame.loc[(frame["record_type"] == "call") &
                      (frame["caller_certified_at_call"] == 1) &
                      frame["ret_24h_mult"].notna() &
                      frame["pair_dead_1h"].notna() &
                      frame["ath_24h_multiplier"].notna()].copy()
    frame["called_at"] = pd.to_datetime(frame["called_at"], utc=True)
    frame = frame.sort_values(["called_at", "call_id"], kind="stable").reset_index(drop=True)
    if len(frame) < 50:
        raise ValueError("Need at least 50 settled certified calls to train")
    return frame


def chronological_split(frame: pd.DataFrame, embargo: timedelta = timedelta(hours=24)) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Walk-forward 60/20/20; remove calls whose 24h outcome overlaps a later split."""
    if not frame["called_at"].is_monotonic_increasing:
        raise ValueError("Rows must be chronologically sorted")
    n = len(frame)
    val_start = frame.iloc[int(n * 0.6)]["called_at"]
    test_start = frame.iloc[int(n * 0.8)]["called_at"]
    available = frame["outcome_24h_captured_at"]
    train = frame.loc[(frame["called_at"] < val_start - embargo) & (available < val_start)].copy()
    val = frame.loc[(frame["called_at"] >= val_start) &
                    (frame["called_at"] < test_start - embargo) & (available < test_start)].copy()
    test = frame.loc[frame["called_at"] >= test_start].copy()
    if min(len(train), len(val), len(test)) < 10:
        raise ValueError("Not enough rows after chronological split and 24h embargo")
    return train, val, test


def calibration(y: np.ndarray, probability: np.ndarray) -> list[dict]:
    output = []
    for lower in np.arange(0, 1, 0.1):
        upper = min(1, lower + 0.1)
        selected = (probability >= lower) & (probability < upper if upper < 1 else probability <= upper)
        if selected.any():
            output.append({"probability": float(probability[selected].mean()),
                           "observed_rate": float(y[selected].mean()), "count": int(selected.sum())})
    return output


def policy_values(test: pd.DataFrame, predicted_buy: np.ndarray, predicted_return: np.ndarray,
                  default_cost_pct: float = 0.03) -> dict:
    """Fully observed 24h quote return supports a direct value estimate for all calls.

    IPS/DR require a logged behavior propensity. A manual wallet buy/skip is
    not one, so we refuse to label an invented propensity as unbiased evidence.
    """
    gross = pd.to_numeric(test["ret_24h_mult"], errors="coerce").to_numpy() - 1
    observed_cost = pd.to_numeric(test.get("slippage_vs_call_pct", pd.Series(index=test.index)),
                                  errors="coerce").to_numpy() / 100
    cost = np.where(np.isfinite(observed_cost), np.maximum(0, observed_cost), default_cost_pct)

    def numeric(name: str) -> np.ndarray:
        return pd.to_numeric(test.get(name, pd.Series(index=test.index)), errors="coerce").to_numpy(dtype=float)

    fees, buy_sol = numeric("total_fee_lamports"), numeric("buy_sol")
    observed = np.isfinite(fees) & (fees >= 0) & np.isfinite(buy_sol) & (buy_sol > 0)
    fee = np.divide(fees, buy_sol * 1e9, out=np.full(len(test), 0.01), where=observed)
    net = (gross + 1) / (1 + cost) - 1 - fee
    behavior = test["action_taken"].to_numpy(dtype=int)
    manual = numeric("manual_action")
    bot = numeric("bot_action")
    realized = numeric("realized_pnl_sol")
    if "position_status" in test:
        realized = np.where(test["position_status"].eq("closed").to_numpy(), realized, np.nan)
    realized_net = np.where(observed, realized - fees / 1e9, np.nan)
    picker = numeric("picker_paper_pnl_sol")
    desk = numeric("desk_paper_pnl_usd")
    values = {"model_policy_direct": float(np.mean(net * predicted_buy)),
              "watched_wallets_direct": float(np.mean(net * behavior)),
              "manual_trades_direct": float(np.mean(net * manual)) if np.isfinite(manual).all() else None,
              "bot_trades_direct": float(np.mean(net * bot)) if np.isfinite(bot).all() else None,
              "observed_fee_rows": int(observed.sum()),
              "buy_everything_direct": float(np.mean(net)),
              "picker_closed_trades": int(np.isfinite(picker).sum()),
              "picker_paper_pnl_sol": float(np.nansum(picker)) if np.isfinite(picker).any() else None,
              "desk_closed_trades": int(np.isfinite(desk).sum()),
              "desk_paper_pnl_usd": float(np.nansum(desk)) if np.isfinite(desk).any() else None,
              "real_trader_realized_pnl_sol": float(np.nansum(realized)) if np.isfinite(realized).any() else None,
              "real_trader_net_pnl_sol": float(np.nansum(realized_net)) if np.isfinite(realized_net).any() else None,
              "real_trader_net_rows": int(np.isfinite(realized_net).sum()),
              "real_trader_avg_exit_efficiency": float(pd.to_numeric(
                  test.get("exit_efficiency", pd.Series(index=test.index)), errors="coerce").mean())
                  if "exit_efficiency" in test and test["exit_efficiency"].notna().any() else None,
              "estimated_fee_fraction": 0.01, "default_slippage_fraction": default_cost_pct}
    if "human_first_action" in test:
        reviewed = test["human_first_action"].isin(["BUY", "SKIP"]).to_numpy()
        values["explicit_human_reviews"] = int(reviewed.sum())
        values["explicit_human_policy_direct"] = (float(np.mean(
            net[reviewed] * (test.loc[reviewed, "human_first_action"].to_numpy() == "BUY")
        )) if reviewed.any() else None)
    if "behavior_propensity" not in test or test["behavior_propensity"].isna().any():
        values["ips_dr"] = {"status": "unavailable", "reason": "Manual action propensities were not logged"}
        return values
    propensity = test["behavior_propensity"].to_numpy(dtype=float)
    if not np.isfinite(propensity).all() or np.any((propensity <= 0.02) | (propensity >= 0.98)):
        values["ips_dr"] = {"status": "unavailable", "reason": "Insufficient behavior-policy overlap"}
        return values
    action_probability = np.where(behavior == 1, propensity, 1 - propensity)
    observed_reward = net * behavior
    predicted_net = (predicted_return + 1) / (1 + default_cost_pct) - 1 - 0.01
    q_observed = predicted_net * behavior
    estimates = {"status": "estimated", "logged_behavior": float(observed_reward.mean())}
    for name, policy in (("model", predicted_buy), ("buy_everything", np.ones_like(behavior))):
        weights = (behavior == policy) / action_probability
        estimates[f"ips_{name}"] = float(np.mean(weights * observed_reward))
        estimates[f"dr_{name}"] = float(np.mean(predicted_net * policy + weights * (observed_reward - q_observed)))
        estimates[f"effective_sample_size_{name}"] = float(weights.sum() ** 2 / max(np.sum(weights ** 2), 1e-9))
    values["ips_dr"] = estimates
    return values


def fit_tabpfn(x: pd.DataFrame, y: np.ndarray):
    if not 0 < len(x) < 2000 or len(y) != len(x):
        raise ValueError("TabPFN-v2 needs paired features and targets for fewer than 2,000 training rows")
    from tabpfn import TabPFNClassifier
    from tabpfn.constants import ModelVersion

    model = TabPFNClassifier.create_default_for_version(ModelVersion.V2)
    model.fit(x.fillna(-1), y)
    return model


def train(path: Path, output: Path, use_tabpfn: bool = False) -> dict:
    frame = read_dataset(path)
    train_rows, val_rows, test_rows = chronological_split(frame)
    if use_tabpfn and len(train_rows) >= 2000:
        raise ValueError("TabPFN-v2 is reserved for fewer than 2,000 training rows")
    x_train, x_val, x_test = map(decision_features, (train_rows, val_rows, test_rows))
    labels = {
        "hit": (frame["ath_24h_multiplier"] >= 2).astype(int),
        "rug": (frame["pair_dead_1h"] == 1).astype(int),
        "return": pd.to_numeric(frame["ret_24h_mult"]) - 1,
    }
    output.mkdir(parents=True, exist_ok=True)
    models: dict = {}
    for name in ("hit", "rug"):
        y_train = labels[name].loc[train_rows.index]
        if y_train.nunique() < 2:
            raise ValueError(f"Training split has only one class for {name}")
        model = CatBoostClassifier(iterations=200, depth=4, learning_rate=0.05,
                                   loss_function="Logloss", verbose=False,
                                   allow_writing_files=False, thread_count=2)
        model.fit(x_train, y_train, eval_set=(x_val, labels[name].loc[val_rows.index]),
                  early_stopping_rounds=25)
        model.save_model(str(output / f"{name}.cbm"))
        models[name] = model
    regressor = CatBoostRegressor(iterations=200, depth=4, learning_rate=0.05,
                                  loss_function="RMSE", verbose=False,
                                  allow_writing_files=False, thread_count=2)
    regressor.fit(x_train, labels["return"].loc[train_rows.index],
                  eval_set=(x_val, labels["return"].loc[val_rows.index]),
                  early_stopping_rounds=25)
    regressor.save_model(str(output / "return.cbm"))
    models["return"] = regressor
    probability = models["hit"].predict_proba(x_test)[:, 1]
    rug_probability = models["rug"].predict_proba(x_test)[:, 1]
    predicted_return = models["return"].predict(x_test)
    model_buy = ((probability >= 0.5) & (rug_probability < 0.5) & (predicted_return > 0)).astype(int)
    y_test = labels["hit"].loc[test_rows.index].to_numpy()
    k = max(1, int(len(test_rows) * 0.1))
    top = np.argsort(probability)[-k:]
    report = {
        "rows": {"total": len(frame), "train": len(train_rows), "validation": len(val_rows), "test": len(test_rows)},
        "split": {"train_through": train_rows["called_at"].max().isoformat(),
                  "validation_from": val_rows["called_at"].min().isoformat(),
                  "test_from": test_rows["called_at"].min().isoformat()},
        "precision_at_10pct": float(y_test[top].mean()),
        "average_precision": float(average_precision_score(y_test, probability)),
        "brier_score": float(brier_score_loss(y_test, probability)),
        "calibration": calibration(y_test, probability),
        "feature_importance": dict(zip(FEATURES, map(float, models["hit"].feature_importances_), strict=True)),
        "policy_values": policy_values(test_rows, model_buy, predicted_return),
        "tabpfn_v2": "not_requested",
    }
    if use_tabpfn:
        targets = labels["hit"].loc[train_rows.index].to_numpy(dtype=np.int64)
        pfn = fit_tabpfn(x_train, targets)
        pfn_probability = pfn.predict_proba(x_test.fillna(-1))[:, 1]
        # Reconstruct the fitted context without pickling Python code or any wallet identifiers.
        np.savez_compressed(output / "tabpfn_context.npz", x=x_train.to_numpy(dtype=float), y=targets)
        pfn_buy = ((pfn_probability >= 0.5) & (rug_probability < 0.5) & (predicted_return > 0)).astype(int)
        report["tabpfn_v2"] = {"average_precision": float(average_precision_score(y_test, pfn_probability)),
                               "precision_at_10pct": float(y_test[np.argsort(pfn_probability)[-k:]].mean()),
                               "calibration": calibration(y_test, pfn_probability),
                               "policy_values": policy_values(test_rows, pfn_buy, predicted_return),
                               "brier_score": float(brier_score_loss(y_test, pfn_probability))}
    manifest = {"model_version": datetime.now(UTC).strftime("scanny-%Y%m%dT%H%M%SZ"),
                "features": list(FEATURES), "report": report}
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
    (output / "nightly-report.json").write_text(json.dumps(report, indent=2))
    return report


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True, type=Path)
    parser.add_argument("--output", default="data/model", type=Path)
    parser.add_argument("--tabpfn", action="store_true", help="Download and evaluate explicit TabPFN-v2")
    args = parser.parse_args()
    print(json.dumps(train(args.dataset, args.output, args.tabpfn), indent=2))


if __name__ == "__main__":
    main()
