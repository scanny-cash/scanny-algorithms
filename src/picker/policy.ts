import type { Decision, Signal, SizeTier } from "../types.js";
import type { TraderConfig } from "../config.js";

export interface JevJudgment {
  catalyst: number;
  freshness: number;
  contradiction: number;
}

export function scoreSignal(signal: Signal, config: TraderConfig, rejectReasons: string[], jev: JevJudgment | null): Decision {
  const c = signal.caller;
  const s = signal.scan;
  const w = signal.smartMoney;
  let score = 20;
  // Shrink a sparse recent sample toward the caller's longer track record.
  const recentWeight = c.prior7dHitRate == null ? 0 : c.prior7dCalls / (c.prior7dCalls + 5);
  const baseline = c.priorHitRate ?? c.prior7dHitRate ?? 0;
  score += 20 * (baseline * (1 - recentWeight) + (c.prior7dHitRate ?? 0) * recentWeight);
  score += 8 * Math.min(1, (c.priorAvgAth ?? 1) / 3);
  score += 8 * Math.min(1, c.multiCallerCount1h / 3);
  score += 12 * Math.min(1, (w.walletsInMint1h ?? 0) / 3);
  score += 5 * Math.min(1, (w.netSol1h ?? 0) / 3);
  score += 7 * Math.min(1, s.volume5mUsd / Math.max(s.liquidityUsd, 1));
  score += 8 * (s.buys5m !== null && s.sells5m !== null && s.buys5m + s.sells5m > 0
    ? s.buys5m / (s.buys5m + s.sells5m) : 0);
  score += 5 * Math.min(1, Math.max(0, s.priceChange5m) / 20);
  if (jev) score += 7 * ((jev.catalyst + jev.freshness + 1 - jev.contradiction) / 3);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const sizeTier: SizeTier = score >= 75 ? "2x" : score >= 55 ? "1x" : "0.5x";
  const multiplier = sizeTier === "2x" ? 2 : sizeTier === "1x" ? 1 : 0.5;
  const solAmount = Math.min(config.maxSolPerTrade, config.baseSol * multiplier);
  const reasons = [...rejectReasons];
  if (score < 45) reasons.push("score below buy threshold");
  if (solAmount <= 0) reasons.push("configured position size is zero");
  return { decision: reasons.length ? "SKIP" : "BUY", sizeTier, solAmount: reasons.length ? 0 : solAmount, score, reasons };
}
