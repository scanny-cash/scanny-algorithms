export function exitAt(entry: bigint, peak: bigint, current: bigint,
  stopLossPct = 5, trailStartPct = 15, trailOffsetPct = 5) {
  const active = peak * 10_000n >= entry * BigInt(Math.round((100 + trailStartPct) * 100));
  const basis = active ? peak : entry;
  const offset = active ? trailOffsetPct : stopLossPct;
  const stop = basis * BigInt(Math.round((100 - offset) * 100)) / 10_000n;
  return { trailing: active, stop, exit: current <= stop,
    reason: active ? "trailing_stop" : "stop_loss" } as const;
}
