import type { CompiledTransactionMessage } from "@solana/kit";
import { tokenUnits, type Receipt } from "./settlement.js";

// pump-fun/pump-public-docs, idl/pump.json (instruction discriminators, mint and user indices).
export const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const COMPUTE = "ComputeBudget111111111111111111111111111111";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const variants = new Map<string, ["buy" | "exact" | "sell", number, number]>([
  ["66063d1201daebea", ["buy", 2, 6]], ["38fc74089edfcd5f", ["exact", 2, 6]],
  ["b817ee6167c5d33d", ["buy", 1, 13]], ["c2ab1c46684d5b2f", ["exact", 1, 13]],
  ["07051dc4f5176550", ["buy", 1, 8]], ["e1f7501ed5b38488", ["exact", 1, 8]],
  ["33e685a4017f83ad", ["sell", 2, 6]], ["5df6823ce7e940b2", ["sell", 1, 13]],
  ["1c92de7726c469d5", ["sell", 1, 8]],
]);

export type SwapIntent = {
  side: "buy" | "sell"; wallet: string; mint: string; amount: bigint; slippageBps: number;
};

export async function buildPumpSwap(intent: SwapIntent, decimals: number,
  priorityFee: number, fetcher: typeof fetch): Promise<string> {
  const buy = intent.side === "buy";
  const amount = tokenUnits(intent.amount, buy ? 9 : decimals);
  const response = await fetcher("https://pumpportal.fun/api/trade-local", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ publicKey: intent.wallet, action: intent.side, mint: intent.mint,
      amount, denominatedInSol: String(buy), slippage: String(intent.slippageBps / 100),
      priorityFee: String(priorityFee), pool: "auto" }),
  });
  if (!response.ok) throw new Error("PumpPortal order HTTP " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 4096) throw new Error("Invalid PumpPortal transaction");
  return bytes.toString("base64");
}

/** Only the bonding curve may consume funds on the fallback route. */
export function verifyPumpSwap(message: CompiledTransactionMessage, receipt: Receipt, intent: SwapIntent,
  simulatedOutput: bigint): void {
  const keys = [...message.staticAccounts, ...receipt.loadedAddresses?.writable ?? [],
    ...receipt.loadedAddresses?.readonly ?? []];
  const instructions = message.version === 1 ? message.instructionHeaders.map((h, i) => ({
    programAddressIndex: h.programAccountIndex, data: message.instructionPayloads[i]!.instructionData,
    accountIndices: message.instructionPayloads[i]!.instructionAccountIndices,
  })) : message.instructions;
  let swaps = 0;
  for (const instruction of instructions) {
    const program = keys[instruction.programAddressIndex];
    if (program === COMPUTE) continue;
    const bytes = Buffer.from(instruction.data ?? []);
    const accounts = (instruction.accountIndices ?? []).map(i => keys[i]);
    if (program === ATA && accounts[0] === intent.wallet && accounts[2] === intent.wallet &&
        accounts[3] === intent.mint && (bytes.length === 0 || (bytes.length === 1 && bytes[0]! <= 1))) continue;
    const variant = variants.get(bytes.subarray(0, 8).toString("hex"));
    if (program !== PUMP || !variant || bytes.length < 24 || ++swaps !== 1 ||
        accounts[variant[1]] !== intent.mint || accounts[variant[2]] !== intent.wallet ||
        (variant[0] === "sell") !== (intent.side === "sell")) throw new Error("Unexpected PumpPortal instruction");
    const first = bytes.readBigUInt64LE(8), second = bytes.readBigUInt64LE(16);
    const minimum = simulatedOutput * BigInt(10000 - intent.slippageBps) / 10000n;
    if (variant[0] === "buy") {
      if (first < minimum || second > intent.amount) throw new Error("Pump buy exceeds size or slippage limit");
    } else if (first !== intent.amount || second < minimum || !second) {
      throw new Error("Pump swap exceeds size or slippage limit");
    }
  }
  if (swaps !== 1) throw new Error("Missing bonding curve instruction");
}
