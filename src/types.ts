export interface Signal {
  version: 1;
  callId: number;
  isFirstCall: boolean;
  calledAt: string;
  mint: string;
  source: { guildId: string; channelId: string; callerId: number };
  scan: {
    symbol: string;
    name: string;
    priceUsd: number;
    marketCapUsd: number;
    liquidityUsd: number;
    volume5mUsd: number;
    volume1hUsd: number;
    volume6hUsd: number;
    volume24hUsd: number;
    priceChange5m: number;
    priceChange1h: number;
    priceChange6h: number;
    priceChange24h: number;
    buys5m: number | null;
    sells5m: number | null;
    buys24h: number;
    sells24h: number;
    top10HolderPct: number | null;
    mintAuthorityRevoked: boolean | null;
    freezeAuthorityRevoked: boolean | null;
    riskScore: number | null;
    riskFlags: string[];
    lpBurnedPct: number | null;
    isPumpFun: boolean;
    pairCreatedAt: string | null;
    webacy: {
      bundlerPct: number | null;
      sniperPct: number | null;
      devPct: number | null;
      holderCount: number | null;
    };
  };
  thesisText: string | null;
  caller: {
    certifiedAtCall: boolean;
    priorCalls: number;
    priorHits: number;
    priorHitRate: number | null;
    priorAvgAth: number | null;
    prior7dCalls: number;
    prior7dHitRate: number | null;
    multiCallerCount1h: number;
  };
  smartMoney: {
    walletsInMint5m: number | null;
    walletsInMint1h: number | null;
    netSol1h: number | null;
  };
}

export type SizeTier = "0.5x" | "1x" | "2x";
export type Decision = {
  decision: "SKIP" | "BUY";
  sizeTier: SizeTier;
  solAmount: number;
  score: number;
  reasons: string[];
};

export function isSignal(value: unknown): value is Signal {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<Signal>;
  return v.version === 1 && Number.isSafeInteger(v.callId) && (v.callId ?? 0) > 0 &&
    typeof v.isFirstCall === "boolean" &&
    typeof v.calledAt === "string" && Number.isFinite(Date.parse(v.calledAt)) &&
    typeof v.mint === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v.mint) &&
    !!v.source && Number.isSafeInteger(v.source.callerId) &&
    !!v.scan && typeof v.scan.symbol === "string" &&
    Number.isFinite(v.scan.priceUsd) && v.scan.priceUsd > 0 &&
    Number.isFinite(v.scan.marketCapUsd) && Number.isFinite(v.scan.liquidityUsd) &&
    !!v.scan.webacy && !!v.caller && typeof v.caller.certifiedAtCall === "boolean" && !!v.smartMoney;
}
