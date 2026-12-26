import { isSolanaWallet } from "./vaultWalletAuth.js";

export const paperDefaults = {
  firstMultiple: 2, firstFraction: 0.5, secondMultiple: 4, secondFraction: 0.25,
  stopPct: 40, trailPct: 25, timeHours: 4, timeMultiple: 1.15,
};

export interface TraderConfig {
  paperExit: typeof paperDefaults;
  port: number;
  dryRun: boolean;
  secret: string;
  dbPath: string;
  minLiquidityUsd: number;
  maxMcapLiqRatio: number;
  maxTop10Pct: number;
  maxBundlerPct: number;
  maxSniperPct: number;
  maxDevPct: number;
  cooldownHours: number;
  baseSol: number;
  maxSolPerTrade: number;
  maxOpenPositions: number;
  dailyMaxLossSol: number;
  maxSlippageBps: number;
  maxSignalAgeSec: number;
  modelInferenceUrl: string | null;
  modelInferenceToken: string | null;
  modelMode: "off" | "shadow" | "active";
  typesafeApiKey: string | null;
  adminToken: string | null;
  vaultWalletAddress: string | null;
  reviewPublicOrigin: string | null;
  solanaRpcUrl: string | null;
  jupiterApiKey: string | null;
  traderPrivateKeyB58: string | null;
  stopLossPct: number;
  trailStartPct: number;
  trailOffsetPct: number;
  maxLiveSol: number;
  maxHumanBuyAgeSec: number;
  tradeAlertUrl: string | null;
  pumpPriorityFeeSol: number;
  exitModelMode: "off" | "shadow" | "active";
  exitModelInferenceUrl: string | null;
  telegramBotToken: string | null;
  privateSignalChannels: { small: string | null; med: string | null; big: string | null };
}

function numberEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
  const raw = env[key];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < min) throw new Error(`${key} must be >= ${min}`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): TraderConfig {
  const dryRun = env.DRY_RUN !== "false";
  const secret = env.PRIVATE_TRADER_WEBHOOK_SECRET ?? "";
  if (secret.length < 32) throw new Error("PRIVATE_TRADER_WEBHOOK_SECRET must be at least 32 characters");
  if (!dryRun && !env.TRADER_PRIVATE_KEY_B58?.trim()) throw new Error("Live mode requires TRADER_PRIVATE_KEY_B58");
  const modelMode = env.MODEL_MODE ?? "off";
  const exitModelMode = env.EXIT_MODEL_MODE ?? "off";
  const adminToken = env.TRADER_ADMIN_TOKEN ?? null;
  if (adminToken && adminToken.length < 32) throw new Error("TRADER_ADMIN_TOKEN must be at least 32 characters");
  const vaultWalletAddress = env.VAULT_WALLET_ADDRESS?.trim() || null;
  const reviewPublicOrigin = env.REVIEW_PUBLIC_ORIGIN?.trim() || null;
  const solanaRpcUrl = env.SOLANA_RPC_URL?.trim() || null;
  if (solanaRpcUrl && new URL(solanaRpcUrl).protocol !== "https:") {
    throw new Error("SOLANA_RPC_URL must use HTTPS");
  }
  if (!dryRun && (!solanaRpcUrl || !env.JUPITER_API_KEY?.trim() || !vaultWalletAddress)) {
    throw new Error("Live mode requires SOLANA_RPC_URL, JUPITER_API_KEY and VAULT_WALLET_ADDRESS");
  }
  if (vaultWalletAddress && !isSolanaWallet(vaultWalletAddress)) {
    throw new Error("VAULT_WALLET_ADDRESS must be a Solana public key");
  }
  if (reviewPublicOrigin && (!reviewPublicOrigin.startsWith("https://") ||
      new URL(reviewPublicOrigin).origin !== reviewPublicOrigin)) {
    throw new Error("REVIEW_PUBLIC_ORIGIN must be an HTTPS origin");
  }
  if (vaultWalletAddress && !adminToken) throw new Error("TRADER_ADMIN_TOKEN is required for review sessions");
  if (!["off", "shadow", "active"].includes(modelMode)) throw new Error("Invalid MODEL_MODE");
  if (!["off", "shadow", "active"].includes(exitModelMode)) throw new Error("Invalid EXIT_MODEL_MODE");
  if (modelMode !== "off" && !env.MODEL_INFERENCE_URL) throw new Error("MODEL_INFERENCE_URL is required for model mode");
  if (modelMode !== "off" && !env.MODEL_INFERENCE_TOKEN) throw new Error("Model scoring requires MODEL_INFERENCE_TOKEN");
  if (exitModelMode !== "off" && !env.EXIT_MODEL_INFERENCE_URL) throw new Error("EXIT_MODEL_INFERENCE_URL is required for exit model mode");
  if (exitModelMode !== "off" && !env.MODEL_INFERENCE_TOKEN) throw new Error("Exit scoring requires MODEL_INFERENCE_TOKEN");
  for (const key of ["STOP_LOSS_PCT", "TRAIL_START_PCT", "TRAIL_OFFSET_PCT"] as const) {
    if (numberEnv(env, key, key === "TRAIL_START_PCT" ? 15 : 5, 0.1) >= 100) {
      throw new Error(`${key} must be below 100`);
    }
  }
  const maxSlippageBps = numberEnv(env, "MAX_SLIPPAGE_BPS", 300, 0);
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps > 10_000) {
    throw new Error("MAX_SLIPPAGE_BPS must be an integer from 0 to 10000");
  }
  const tradeAlertUrl = env.TRADING_ALERT_WEBHOOK_URL?.trim() || null;
  if (tradeAlertUrl && !/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(tradeAlertUrl)) {
    throw new Error("Invalid private Discord trading webhook");
  }
  const maxOpenPositions = numberEnv(env, "MAX_OPEN_POSITIONS", 3, 0);
  if (!Number.isSafeInteger(maxOpenPositions)) throw new Error("MAX_OPEN_POSITIONS must be an integer");
  const maxLiveSol = numberEnv(env, "LIVE_MAX_SOL_PER_TRADE", 2, 0.001);
  const paperExit = {
    firstMultiple: numberEnv(env, "PAPER_TP1_MULT", paperDefaults.firstMultiple, 1),
    firstFraction: numberEnv(env, "PAPER_TP1_FRACTION", paperDefaults.firstFraction, 0.000001),
    secondMultiple: numberEnv(env, "PAPER_TP2_MULT", paperDefaults.secondMultiple, 1),
    secondFraction: numberEnv(env, "PAPER_TP2_FRACTION", paperDefaults.secondFraction, 0.000001),
    stopPct: numberEnv(env, "PAPER_STOP_PCT", paperDefaults.stopPct, 0.1),
    trailPct: numberEnv(env, "PAPER_TRAIL_PCT", paperDefaults.trailPct, 0.1),
    timeHours: numberEnv(env, "PAPER_TIME_HOURS", paperDefaults.timeHours, 0.01),
    timeMultiple: numberEnv(env, "PAPER_TIME_MULT", paperDefaults.timeMultiple, 0),
  };
  if (paperExit.firstFraction + paperExit.secondFraction > 1 ||
      paperExit.secondMultiple <= paperExit.firstMultiple || paperExit.stopPct > 100 || paperExit.trailPct >= 100) {
    throw new Error("Invalid paper exit policy");
  }
  const channels = { small: env.PRIVATE_SIGNAL_CHANNEL_SMALL ?? null,
    med: env.PRIVATE_SIGNAL_CHANNEL_MED ?? null, big: env.PRIVATE_SIGNAL_CHANNEL_BIG ?? null };
  for (const value of Object.values(channels)) {
    if (value && !/^-?\d{5,20}$/.test(value)) throw new Error("Private Telegram channel IDs must be numeric");
  }
  if (Object.values(channels).some(Boolean) && !env.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN is required for private signal channels");
  }
  return {
    paperExit,
    port: numberEnv(env, "PORT", 8787, 1),
    dryRun,
    secret,
    dbPath: env.TRADER_DB_PATH ?? "data/trader.sqlite",
    minLiquidityUsd: numberEnv(env, "MIN_LIQUIDITY_USD", 20_000, 0),
    maxMcapLiqRatio: numberEnv(env, "MAX_MCAP_LIQ_RATIO", 10, 0),
    maxTop10Pct: numberEnv(env, "MAX_TOP10_PCT", 35, 0),
    maxBundlerPct: numberEnv(env, "MAX_BUNDLER_PCT", 20, 0),
    maxSniperPct: numberEnv(env, "MAX_SNIPER_PCT", 15, 0),
    maxDevPct: numberEnv(env, "MAX_DEV_PCT", 10, 0),
    cooldownHours: numberEnv(env, "BUY_COOLDOWN_HOURS", 24, 0),
    baseSol: numberEnv(env, "BASE_SOL_PER_TRADE", 0.05, 0),
    maxSolPerTrade: numberEnv(env, "MAX_SOL_PER_TRADE", dryRun ? 0.1 : maxLiveSol, 0),
    maxOpenPositions,
    dailyMaxLossSol: numberEnv(env, "DAILY_MAX_LOSS_SOL", 0.25, 0),
    maxSlippageBps,
    maxSignalAgeSec: numberEnv(env, "MAX_SIGNAL_AGE_SEC", 60, 1),
    modelInferenceUrl: env.MODEL_INFERENCE_URL ?? null,
    modelInferenceToken: env.MODEL_INFERENCE_TOKEN ?? null,
    modelMode: modelMode as TraderConfig["modelMode"],
    typesafeApiKey: env.TYPESAFE_API_KEY ?? null,
    adminToken,
    vaultWalletAddress,
    reviewPublicOrigin,
    solanaRpcUrl,
    jupiterApiKey: env.JUPITER_API_KEY?.trim() || null,
    traderPrivateKeyB58: dryRun ? null : env.TRADER_PRIVATE_KEY_B58?.trim() || null,
    stopLossPct: numberEnv(env, "STOP_LOSS_PCT", 5, 0.1),
    trailStartPct: numberEnv(env, "TRAIL_START_PCT", 15, 0.1),
    trailOffsetPct: numberEnv(env, "TRAIL_OFFSET_PCT", 5, 0.1),
    maxLiveSol,
    maxHumanBuyAgeSec: numberEnv(env, "MAX_HUMAN_BUY_AGE_SEC", 0, 0),
    tradeAlertUrl,
    pumpPriorityFeeSol: numberEnv(env, "PUMP_PRIORITY_FEE_SOL", 0, 0),
    exitModelMode: exitModelMode as TraderConfig["exitModelMode"],
    exitModelInferenceUrl: env.EXIT_MODEL_INFERENCE_URL ?? null,
    telegramBotToken: env.TELEGRAM_BOT_TOKEN ?? null,
    privateSignalChannels: channels,
  };
}
