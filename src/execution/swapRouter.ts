import { getCompiledTransactionMessageDecoder, getTransactionDecoder, type Transaction } from "@solana/kit";
import type { TraderConfig } from "../config.js";
import { buildPumpSwap, verifyPumpSwap, type SwapIntent } from "./pumpPortal.js";
import { atoms, walletDelta, type Receipt } from "./settlement.js";

const SOL = "So11111111111111111111111111111111111111112";
export const GAS_RESERVE = 10_000_000n;
type JupiterOrder = {
  transaction: string | null; requestId: string; outputMint: string; inputMint: string;
  inAmount: string; outAmount: string; otherAmountThreshold: string; slippageBps: number;
  taker?: string; lastValidBlockHeight?: string; errorCode?: number;
};
export type PreparedSwap = {
  transaction: Transaction; blockhash: string; expiry: number | null; output: bigint;
  route: "jupiter" | "pump"; requestId?: string;
};

export class SwapRouter {
  private nextJupiterAt = 0;
  private requestGate: Promise<void> = Promise.resolve();

  constructor(private config: TraderConfig, private fetcher: typeof fetch, private requestIntervalMs: number) {}

  private async generalJupiterRequest(url: string): Promise<Response> {
    const previous = this.requestGate;
    let release!: () => void;
    this.requestGate = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const delay = this.nextJupiterAt - Date.now();
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      this.nextJupiterAt = Date.now() + this.requestIntervalMs;
    } finally { release(); }
    return this.fetcher(url, { headers: { "x-api-key": this.config.jupiterApiKey! },
      redirect: "error", signal: AbortSignal.timeout(8_000) });
  }

  async entryLamportsForUsd(usd: 50 = 50): Promise<string> {
    const response = await this.generalJupiterRequest(`https://api.jup.ag/price/v3?ids=${SOL}`);
    if (!response.ok) throw new Error(`SOL price HTTP ${response.status}`);
    const body = await response.json() as Record<string, { usdPrice?: number }>;
    const price = body[SOL]?.usdPrice;
    if (!price || !Number.isFinite(price) || price <= 0) throw new Error("Current SOL/USD price unavailable");
    const lamports = Math.round(usd / price * 1e9);
    if (!Number.isSafeInteger(lamports) || lamports <= 0 || lamports > Math.min(this.config.maxLiveSol, this.config.maxSolPerTrade) * 1e9) {
      throw new Error("$50 entry exceeds configured SOL cap");
    }
    return String(lamports);
  }

  async rpc(method: string, params: unknown[]): Promise<unknown> {
    const response = await this.fetcher(this.config.solanaRpcUrl!, { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(8_000), redirect: "error" });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const data = await response.json() as { result?: unknown; error?: { message?: string } };
    if (data.error || data.result === undefined) throw new Error("RPC " + method + " failed");
    return data.result;
  }

  async balance(wallet: string): Promise<bigint> {
    const result = await this.rpc("getBalance", [wallet, { commitment: "confirmed" }]) as { value?: number };
    if (!Number.isSafeInteger(result.value)) throw new Error("Invalid SOL balance");
    return BigInt(result.value!);
  }

  private async jupiter(intent: SwapIntent, quoteOnly: boolean): Promise<JupiterOrder | null> {
    const inputMint = intent.side === "buy" ? SOL : intent.mint;
    const outputMint = intent.side === "buy" ? intent.mint : SOL;
    const query = new URLSearchParams({ inputMint, outputMint, amount: String(intent.amount),
      maxSupportedTransactionVersion: "1", excludeRouters: "jupiterz",
      slippageBps: String(intent.slippageBps) });
    if (!quoteOnly) query.set("taker", intent.wallet);
    const response = await this.generalJupiterRequest("https://api.jup.ag/swap/v2/order?" + query);
    if (response.status === 400 || response.status === 404) {
      const body = await response.json() as { error?: string; errorCode?: string };
      if (/no (?:routes?|quotes?)|could not find any route|not tradable|no_route|token_not_tradable/i.test(
        String(body.error) + " " + String(body.errorCode))) return null;
    }
    if (!response.ok) throw new Error("Jupiter order HTTP " + response.status);
    const order = await response.json() as JupiterOrder;
    if (!order.transaction && order.outAmount === "0" && !order.errorCode) return null;
    if (order.inputMint !== inputMint || order.outputMint !== outputMint ||
        order.inAmount !== String(intent.amount) || !atoms(order.outAmount)) {
      throw new Error("Swap quote does not match the requested trade");
    }
    if (!quoteOnly && (!order.transaction || !order.requestId || order.taker !== intent.wallet ||
        !Number.isInteger(order.slippageBps) || order.slippageBps < 0 || order.slippageBps > intent.slippageBps ||
        !atoms(order.otherAmountThreshold) ||
        BigInt(order.otherAmountThreshold) < BigInt(order.outAmount) * BigInt(10000 - intent.slippageBps) / 10000n)) {
      throw new Error("Jupiter returned an invalid swap or slippage limit");
    }
    return order;
  }

  private async pumpDecimals(intent: SwapIntent): Promise<number> {
    const result = await this.rpc("getTokenAccountsByOwner", [intent.wallet, { mint: intent.mint },
      { encoding: "jsonParsed", commitment: "confirmed" }]) as
      { value: Array<{ account: { data: { parsed: { info: { tokenAmount: { amount: string; decimals: number } } } } } }> };
    for (const item of result.value) {
      const balance = item.account.data.parsed.info.tokenAmount;
      if (atoms(balance.amount) && BigInt(balance.amount) >= intent.amount) return balance.decimals;
    }
    throw new Error("Insufficient tokens for a full exit");
  }

  async quoteSell(intent: SwapIntent, pump: boolean): Promise<bigint> {
    const order = await this.jupiter(intent, true);
    if (order) return BigInt(order.outAmount);
    if (!pump) throw new Error("No sell route");
    return (await this.prepare(intent, pump, null)).output;
  }

  async prepare(intent: SwapIntent, pump: boolean, quote?: null): Promise<PreparedSwap> {
    const order = quote === null ? null : await this.jupiter(intent, false);
    if (!order && !pump) throw new Error("No swap route");
    const wire = order ? order.transaction! : await buildPumpSwap(intent,
      intent.side === "buy" ? 9 : await this.pumpDecimals(intent), this.config.pumpPriorityFeeSol, this.fetcher);
    const transaction = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (message.staticAccounts[0] !== intent.wallet || Object.keys(transaction.signatures).length !== 1 ||
        !(intent.wallet in transaction.signatures)) throw new Error("Unexpected swap signer or fee payer");
    const simulation = await this.rpc("simulateTransaction", [wire, {
      encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: false,
    }]) as { value: Receipt };
    const delta = walletDelta(simulation.value, intent.wallet, intent.mint);
    if (delta.failed || delta.fee > GAS_RESERVE) throw new Error("Swap simulation failed or fee exceeds reserve");
    const buy = intent.side === "buy";
    if (buy ? -delta.sol < intent.amount || -delta.sol > intent.amount + GAS_RESERVE || delta.tokens <= 0n
      : -delta.tokens !== intent.amount || delta.sol <= 0n) {
      throw new Error("Simulated wallet change does not match the trade");
    }
    const output = buy ? delta.tokens : delta.sol + delta.fee;
    if (order && output < BigInt(order.otherAmountThreshold)) throw new Error("Simulated output below minimum");
    if (!order) verifyPumpSwap(message, simulation.value, intent, output);
    const expiry = Number(order?.lastValidBlockHeight);
    return { transaction, blockhash: message.lifetimeToken, output,
      route: order ? "jupiter" : "pump", requestId: order?.requestId,
      expiry: Number.isSafeInteger(expiry) && expiry > 0 ? expiry : null };
  }

  async submit(order: PreparedSwap, signedTransaction: string, signature: string): Promise<void> {
    if (order.route === "pump") {
      const id = await this.rpc("sendTransaction", [signedTransaction, {
        encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 2,
      }]);
      if (id !== signature) throw new Error("RPC signature mismatch");
      return;
    }
    const response = await this.fetcher("https://api.jup.ag/swap/v2/execute", {
      method: "POST", headers: { "Content-Type": "application/json", "x-api-key": this.config.jupiterApiKey! },
      body: JSON.stringify({ signedTransaction, requestId: order.requestId,
        ...(order.expiry ? { lastValidBlockHeight: String(order.expiry) } : {}) }),
      redirect: "error", signal: AbortSignal.timeout(45_000) });
    if (!response.ok) throw new Error("Jupiter execute HTTP " + response.status);
    const result = await response.json() as { signature?: string; status?: string };
    if (result.signature !== signature || result.status !== "Success") throw new Error("Checking swap on chain");
  }
}
