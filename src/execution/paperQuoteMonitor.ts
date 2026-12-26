import { Store } from "../store.js";
import { advancePaperPosition, markDeskTrade } from "./paper.js";
import type { TraderConfig } from "../config.js";
import { queryExitModel } from "./exitModel.js";

type Quote = { mint: string; priceUsd: number; liquidityUsd: number };
type Pair = { chainId?: string; baseToken?: { address?: string }; priceUsd?: string;
  liquidity?: { usd?: number | null } };

export function selectPaperQuotes(mints: string[], pairs: Pair[], priceOnly?: Map<string, number>): Map<string, Quote> {
  const wanted = new Set(mints);
  const quotes = new Map<string, Quote>();
  for (const pair of pairs) {
    const mint = pair.baseToken?.address;
    const priceUsd = Number(pair.priceUsd);
    const liquidityUsd = pair.liquidity?.usd;
    if (pair.chainId !== "solana" || !mint || !wanted.has(mint) || !Number.isFinite(priceUsd) || priceUsd <= 0) continue;
    // Some bonding curves publish only a base-token price. Never invent liquidity for the model.
    if (liquidityUsd == null && priceOnly && !priceOnly.has(mint)) priceOnly.set(mint, priceUsd);
    if (typeof liquidityUsd !== "number" || !Number.isFinite(liquidityUsd) || liquidityUsd < 0) continue;
    if (!quotes.has(mint) || liquidityUsd > quotes.get(mint)!.liquidityUsd) {
      quotes.set(mint, { mint, priceUsd, liquidityUsd });
    }
  }
  return quotes;
}

let inFlight = false;
export async function pollPaperQuotesOnce(store: Store, now = new Date(), fetcher = fetch,
  config?: TraderConfig): Promise<{
  positions: number; quoted: number; closed: number
}> {
  if (inFlight) return { positions: 0, quoted: 0, closed: 0 };
  inFlight = true;
  try {
    const positions = store.openPositions();
    const manual = config ? store.pendingDeskTrades(now) : [];
    if (!positions.length && !manual.length) return { positions: 0, quoted: 0, closed: 0 };
    const mints = [...new Set([...manual, ...positions].map((position) => position.mint))];
    const quotes = new Map<string, Quote>();
    const priceOnly = new Map<string, number>();
    for (let i = 0; i < mints.length; i += 30) {
      const batch = mints.slice(i, i + 30);
      const response = await fetcher(`https://api.dexscreener.com/tokens/v1/solana/${batch.join(",")}`,
        { redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`Quote HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (!Array.isArray(body)) throw new Error("Invalid quote response");
      for (const [mint, quote] of selectPaperQuotes(batch, body as Pair[], priceOnly)) quotes.set(mint, quote);
    }
    if (config) for (const trade of manual) {
      const price = quotes.get(trade.mint)?.priceUsd ?? priceOnly.get(trade.mint);
      if (price) markDeskTrade(store, trade, price, config, now);
    }
    let quoted = 0;
    let closed = 0;
    for (const position of positions) {
      const quote = quotes.get(position.mint);
      if (!quote) continue;
      const quoteId = store.recordPaperQuote(position, quote.priceUsd, quote.liquidityUsd, now);
      const features = store.exitFeatures(position, quote.priceUsd, quote.liquidityUsd, now);
      const updated = advancePaperPosition(store, position, quote.priceUsd, now, config?.paperExit);
      quoted += 1;
      if (updated.status === "closed") { closed += 1; continue; }
      if (config?.exitModelMode !== "off" && config?.exitModelInferenceUrl) {
        try {
          const result = await queryExitModel(config.exitModelInferenceUrl, features, config.modelInferenceToken);
          const applied = config.exitModelMode === "active" && result.recommendation === "SELL";
          store.recordExitScore(quoteId, position.id, result, applied);
          if (applied) {
            store.recordPaperExit(updated, "model_exit", updated.remaining_fraction,
              quote.priceUsd / position.entry_price_usd, now);
            closed += 1;
          }
        } catch { process.stderr.write("Exit model scoring failed\n"); }
      }
    }
    return { positions: positions.length, quoted, closed };
  } finally { inFlight = false; }
}

export function startPaperQuoteMonitor(store: Store, config: TraderConfig): void {
  void pollPaperQuotesOnce(store, new Date(), fetch, config).catch(() => process.stderr.write("Paper quote poll failed\n"));
  const timer = setInterval(() => {
    void pollPaperQuotesOnce(store, new Date(), fetch, config).catch(() => process.stderr.write("Paper quote poll failed\n"));
  }, 15_000);
  timer.unref();
}
