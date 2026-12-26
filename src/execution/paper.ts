import type { Signal } from "../types.js";
import { paperDefaults, type TraderConfig } from "../config.js";
import { Store, type DeskPaperTrade, type PaperPosition } from "../store.js";
import { exitAt } from "./exitPolicy.js";

/** Manual paper trades start at the first new quote, never the historical call price. */
export function markDeskTrade(store: Store, trade: DeskPaperTrade, priceUsd: number, config: TraderConfig, at: Date) {
  if (!Number.isFinite(priceUsd) || priceUsd <= 0 || !["waiting", "open"].includes(trade.state)) return;
  const slip = Math.min(config.maxSlippageBps, 100) / 10_000;
  const entry = trade.entry_price_usd ?? priceUsd * (1 + slip);
  const value = Math.round(50_000_000 * priceUsd / entry * (1 - slip));
  if (!Number.isSafeInteger(value)) return;
  const peak = Math.max(value, Math.round((trade.peak_usd ?? 50) * 1e6));
  const policy = exitAt(50_000_000n, BigInt(peak), BigInt(value),
    config.stopLossPct, config.trailStartPct, config.trailOffsetPct);
  store.saveDeskTrade(trade, { ...trade, state: policy.exit ? "closed" : "open",
    entry_price_usd: entry, peak_usd: peak / 1e6, value_usd: value / 1e6, stop_usd: Number(policy.stop) / 1e6,
    exit_reason: policy.exit ? policy.reason : null }, at);
}

export function paperBuy(store: Store, signal: Signal, solAmount: number, config: TraderConfig, now = new Date()): PaperPosition {
  if (!config.dryRun) throw new Error("Paper executor requires DRY_RUN=true");
  const simulatedSlippageBps = Math.min(100, config.maxSlippageBps);
  const entry = signal.scan.priceUsd * (1 + simulatedSlippageBps / 10_000);
  return store.openPaperPosition(signal, solAmount, entry, config.maxOpenPositions,
    new Date(now.getTime() - config.cooldownHours * 3600_000), now);
}

/** Quote-driven paper exits. A quote is an observation, never a signed transaction. */
export function advancePaperPosition(store: Store, position: PaperPosition, priceUsd: number,
  now = new Date(), policy = paperDefaults): PaperPosition {
  if (!Number.isFinite(priceUsd) || priceUsd < 0) throw new Error("Invalid quote");
  const multiple = priceUsd / position.entry_price_usd;
  const peak = Math.max(position.peak_multiple, multiple);
  store.updatePeak(position.id, peak);
  let current = { ...position, peak_multiple: peak };
  if (!current.rung_2x && multiple >= policy.firstMultiple) current = store.recordPaperExit(current, "tp_2x", policy.firstFraction, multiple, now);
  if (current.status === "closed") return current;
  if (!current.rung_4x && multiple >= policy.secondMultiple) current = store.recordPaperExit(current, "tp_4x", policy.secondFraction, multiple, now);
  if (current.status === "closed") return current;
  const ageMs = now.getTime() - new Date(position.entry_at).getTime();
  if (multiple <= 1 - policy.stopPct / 100) return store.recordPaperExit(current, "hard_stop", current.remaining_fraction, multiple, now);
  if (peak >= 1.5 && multiple <= peak * (1 - policy.trailPct / 100)) return store.recordPaperExit(current, "trailing_stop", current.remaining_fraction, multiple, now);
  if (ageMs >= policy.timeHours * 3600_000 && multiple < policy.timeMultiple) return store.recordPaperExit(current, "time_stop", current.remaining_fraction, multiple, now);
  return current;
}
