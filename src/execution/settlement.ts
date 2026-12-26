/** Bigint wallet deltas are shared by unsigned simulation and confirmed receipts. */
export type TokenBalance = { owner: string; mint: string; uiTokenAmount: { amount: string; decimals: number } };
export type Receipt = {
  err: unknown; fee: number; preBalances: number[]; postBalances: number[];
  preTokenBalances: TokenBalance[]; postTokenBalances: TokenBalance[];
  loadedAddresses?: { writable: string[]; readonly: string[] };
};

export function atoms(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,20}$/.test(value) && BigInt(value) > 0n;
}

export function walletDelta(meta: Receipt, wallet: string, mint: string) {
  if (!meta || meta.err === undefined || !Number.isSafeInteger(meta.fee) || meta.fee < 0) {
    throw new Error("Missing transaction metadata");
  }
  const fee = BigInt(meta.fee);
  if (meta.err !== null) return { failed: true, fee, sol: -fee, tokens: 0n };
  const before = meta.preBalances?.[0], after = meta.postBalances?.[0];
  if (before == null || after == null || !Number.isSafeInteger(before) || !Number.isSafeInteger(after) ||
      before < 0 || after < 0) throw new Error("Invalid wallet SOL balances");
  const deltas = new Map<string, bigint>();
  function sum(rows: TokenBalance[], sign: bigint) {
    if (!Array.isArray(rows)) throw new Error("Missing token balances");
    for (const row of rows) {
      if (row.owner !== wallet) continue;
      const amount = row.uiTokenAmount?.amount;
      if (amount !== "0" && !atoms(amount)) throw new Error("Invalid token balance");
      deltas.set(row.mint, (deltas.get(row.mint) ?? 0n) + sign * BigInt(amount));
    }
  }
  sum(meta.preTokenBalances, -1n);
  sum(meta.postTokenBalances, 1n);
  for (const [asset, delta] of deltas) {
    if (asset !== mint && delta !== 0n) throw new Error("Swap changes another wallet token");
  }
  return { failed: false, sol: BigInt(after) - BigInt(before), tokens: deltas.get(mint) ?? 0n, fee };
}

export function tokenUnits(amount: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255 || amount <= 0n) {
    throw new Error("Invalid token quantity");
  }
  const digits = String(amount).padStart(decimals + 1, "0");
  return decimals ? digits.slice(0, -decimals) + "." + digits.slice(-decimals) : digits;
}
