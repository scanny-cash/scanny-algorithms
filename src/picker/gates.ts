import type { Signal } from "../types.js";
import type { TraderConfig } from "../config.js";

export function hardRejectReasons(signal: Signal, config: TraderConfig, boughtRecently: boolean): string[] {
  const { scan } = signal;
  const reasons: string[] = [];
  if (!signal.caller.certifiedAtCall) reasons.push("caller was not certified at call time");
  if (scan.mintAuthorityRevoked !== true) reasons.push("mint authority not proven revoked");
  if (scan.freezeAuthorityRevoked !== true) reasons.push("freeze authority not proven revoked");
  if (scan.liquidityUsd < config.minLiquidityUsd) reasons.push("liquidity below minimum");
  if (scan.liquidityUsd <= 0 || scan.marketCapUsd / scan.liquidityUsd > config.maxMcapLiqRatio) reasons.push("market cap/liquidity ratio too high");
  if (scan.top10HolderPct === null || scan.top10HolderPct > config.maxTop10Pct) reasons.push("top 10 concentration unknown or high");
  for (const [label, value, max] of [
    ["bundler", scan.webacy.bundlerPct, config.maxBundlerPct],
    ["sniper", scan.webacy.sniperPct, config.maxSniperPct],
    ["dev", scan.webacy.devPct, config.maxDevPct],
  ] as const) {
    if (value === null || !Number.isFinite(value) || value > max) reasons.push(`${label} concentration unknown or high`);
  }
  if (boughtRecently) reasons.push("mint bought within cooldown");
  return reasons;
}
