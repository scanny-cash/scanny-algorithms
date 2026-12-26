"""Decision-time feature contract. Never infer features from all dataset columns."""

from __future__ import annotations

import pandas as pd

FEATURES = (
    "caller_certified_at_call",
    "is_first_call",
    "entry_price_usd",
    "entry_mcap_usd",
    "liquidity_usd",
    "mcap_to_liq_ratio",
    "vol_5m_usd",
    "vol_1h_usd",
    "vol_6h_usd",
    "vol_24h_usd",
    "chg_5m_pct",
    "chg_1h_pct",
    "chg_6h_pct",
    "chg_24h_pct",
    "buys_24h",
    "sells_24h",
    "buy_sell_ratio_24h",
    "top10_holder_pct",
    "risk_score",
    "risk_flags_count",
    "mint_auth_revoked",
    "freeze_auth_revoked",
    "lp_burned_pct",
    "is_pump_fun",
    "token_age_sec",
    "holder_count",
    "sniper_pct",
    "bundler_pct",
    "fresh_wallet_pct",
    "dev_holds_pct",
    "has_thesis",
    "thesis_length",
    "caller_prior_calls",
    "caller_prior_hits",
    "caller_prior_hit_rate",
    "caller_prior_avg_ath",
    "caller_prior_7d_calls",
    "caller_prior_7d_hit_rate",
    "smart_wallets_in_mint_5m",
    "smart_wallets_in_mint_1h",
    "smart_money_net_sol_1h",
    "jev_catalyst",
    "jev_freshness",
    "jev_contradiction",
)

FORBIDDEN = {
    "desk_paper_pnl_usd", "picker_paper_pnl_sol", "manual_action", "bot_action",
    "ath_24h_multiplier", "outcome_24h_captured_at", "ath_multiplier", "ath_observed_at", "time_to_ath_sec", "current_multiplier",
    "hit_2x", "hit_3x", "hit_1_5x", "ret_5m_mult", "ret_15m_mult",
    "ret_1h_mult", "ret_4h_mult", "ret_24h_mult", "realized_pnl_sol",
    "realized_pnl_usd", "action_taken", "position_status", "wallet_address",
    "human_first_action", "human_last_action", "human_first_decided_at",
    "human_first_recorded_at", "human_decision_count",
    "avg_entry_price_usd", "avg_exit_price_usd", "exit_efficiency",
}
assert not FORBIDDEN.intersection(FEATURES)


def decision_features(rows: pd.DataFrame) -> pd.DataFrame:
    """Use the same ordered columns for training and live inference."""
    data = pd.DataFrame(index=rows.index)
    for name in FEATURES:
        data[name] = pd.to_numeric(rows[name], errors="coerce") if name in rows else float("nan")
    return data.astype("float64")


def signal_to_row(signal: dict) -> dict:
    """Map a signed webhook snapshot to dataset feature names, with no outcome fields."""
    scan = signal["scan"]
    caller = signal["caller"]
    smart = signal["smartMoney"]
    webacy = scan["webacy"]
    judgment = signal.get("jev") or {}
    buys = scan.get("buys24h")
    sells = scan.get("sells24h")
    from datetime import datetime

    pair_created = scan.get("pairCreatedAt")
    age = (datetime.fromisoformat(signal["calledAt"]) -
           datetime.fromisoformat(pair_created)).total_seconds() if pair_created else None
    return {
        "jev_catalyst": judgment.get("catalyst"),
        "jev_freshness": judgment.get("freshness"),
        "jev_contradiction": judgment.get("contradiction"),
        "caller_certified_at_call": int(caller["certifiedAtCall"]),
        "is_first_call": int(signal["isFirstCall"]),
        "entry_price_usd": scan["priceUsd"],
        "entry_mcap_usd": scan["marketCapUsd"],
        "liquidity_usd": scan["liquidityUsd"],
        "mcap_to_liq_ratio": scan["marketCapUsd"] / scan["liquidityUsd"] if scan["liquidityUsd"] else None,
        "vol_5m_usd": scan["volume5mUsd"],
        "vol_1h_usd": scan["volume1hUsd"],
        "vol_6h_usd": scan["volume6hUsd"],
        "vol_24h_usd": scan["volume24hUsd"],
        "chg_5m_pct": scan["priceChange5m"],
        "chg_1h_pct": scan["priceChange1h"],
        "chg_6h_pct": scan["priceChange6h"],
        "chg_24h_pct": scan["priceChange24h"],
        "buys_24h": buys,
        "sells_24h": sells,
        "buy_sell_ratio_24h": buys / (buys + sells) if buys is not None and sells is not None and buys + sells else None,
        "top10_holder_pct": scan["top10HolderPct"],
        "risk_score": scan["riskScore"],
        "risk_flags_count": len(scan["riskFlags"]),
        "mint_auth_revoked": scan["mintAuthorityRevoked"],
        "freeze_auth_revoked": scan["freezeAuthorityRevoked"],
        "lp_burned_pct": scan["lpBurnedPct"],
        "is_pump_fun": scan["isPumpFun"],
        "token_age_sec": max(0, age) if age is not None else None,
        "holder_count": webacy["holderCount"],
        "sniper_pct": webacy["sniperPct"],
        "bundler_pct": webacy["bundlerPct"],
        "dev_holds_pct": webacy["devPct"],
        "has_thesis": int(bool(signal.get("thesisText"))),
        "thesis_length": len(signal.get("thesisText") or ""),
        "caller_prior_calls": caller["priorCalls"],
        "caller_prior_hits": caller["priorHits"],
        "caller_prior_hit_rate": caller["priorHitRate"],
        "caller_prior_avg_ath": caller["priorAvgAth"],
        "caller_prior_7d_calls": caller["prior7dCalls"],
        "caller_prior_7d_hit_rate": caller["prior7dHitRate"],
        "smart_wallets_in_mint_5m": smart["walletsInMint5m"],
        "smart_wallets_in_mint_1h": smart["walletsInMint1h"],
        "smart_money_net_sol_1h": smart["netSol1h"],
    }

def settled_snapshots(frame: pd.DataFrame) -> pd.DataFrame:
    """Only frozen horizon labels can participate in a chronological backtest."""
    if not {"ath_24h_multiplier", "outcome_24h_captured_at"} <= set(frame):
        raise ValueError("Re-export with frozen 24h outcome fields before training")
    frame = frame.copy()
    for key in ("called_at", "outcome_24h_captured_at"):
        frame[key] = pd.to_datetime(frame[key], utc=True, format="ISO8601")
    delay = frame["outcome_24h_captured_at"] - frame["called_at"]
    valid = delay.between(pd.Timedelta(hours=24), pd.Timedelta(hours=30))
    return frame.loc[valid & frame["ath_24h_multiplier"].notna()].copy()
