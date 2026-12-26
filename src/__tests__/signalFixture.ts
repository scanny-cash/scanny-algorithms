import type { Signal } from "../types.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
export function signal(callId = 1, mint = MINT): Signal {
  return {
    version: 1, callId, isFirstCall: true, calledAt: new Date().toISOString(), mint,
    source: { guildId: "g", channelId: "c", callerId: 4 },
    scan: {
      symbol: "TEST", name: "Test Token", priceUsd: 0.001,
      marketCapUsd: 100_000, liquidityUsd: 50_000,
      volume5mUsd: 100_000, volume1hUsd: 250_000, volume6hUsd: 500_000, volume24hUsd: 1_000_000,
      priceChange5m: 30, priceChange1h: 50, priceChange6h: 70, priceChange24h: 90,
      buys5m: 80, sells5m: 20, buys24h: 800, sells24h: 200,
      top10HolderPct: 12, mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true, riskScore: 5, riskFlags: [],
      lpBurnedPct: 100, isPumpFun: false, pairCreatedAt: new Date(Date.now() - 3600_000).toISOString(),
      webacy: { bundlerPct: 2, sniperPct: 3, devPct: 1, holderCount: 300 },
    },
    thesisText: "A test thesis",
    caller: { certifiedAtCall: true, priorCalls: 20, priorHits: 14, priorHitRate: 0.7,
      priorAvgAth: 2.5, prior7dCalls: 5, prior7dHitRate: 0.8, multiCallerCount1h: 3 },
    smartMoney: { walletsInMint5m: 2, walletsInMint1h: 3, netSol1h: 4 },
  };
}
