import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { exitAt } from "../execution/exitPolicy.js";
import { tokenUnits, walletDelta } from "../execution/settlement.js";
import { hardRejectReasons } from "../picker/gates.js";
import { scoreSignal } from "../picker/policy.js";
import { signal } from "./signalFixture.js";

const testConfig = loadConfig({
  PRIVATE_TRADER_WEBHOOK_SECRET: "x".repeat(32),
});

describe("picker gates and scoring policy", () => {
  it("accepts a certified call that satisfies all deterministic risk gates", () => {
    const s = signal();
    const reasons = hardRejectReasons(s, testConfig, false);
    expect(reasons).toEqual([]);
    const decision = scoreSignal(s, testConfig, reasons, null);
    expect(decision.decision).toBe("BUY");
    expect(decision.score).toBeGreaterThan(0);
  });

  it("rejects uncertified callers, active mint/freeze authority, and cooldown repeats", () => {
    const s = signal();
    s.caller.certifiedAtCall = false;
    s.scan.mintAuthorityRevoked = false;
    const reasons = hardRejectReasons(s, testConfig, true);
    expect(reasons.length).toBeGreaterThanOrEqual(3);
    const decision = scoreSignal(s, testConfig, reasons, null);
    expect(decision.decision).toBe("SKIP");
  });
});

describe("exit ladder policy", () => {
  it("triggers fixed stop loss before trailing threshold is reached", () => {
    const entry = 1_000_000_000n;
    const result = exitAt(entry, 1_100_000_000n, 949_000_000n, 5, 15, 5);
    expect(result.trailing).toBe(false);
    expect(result.exit).toBe(true);
    expect(result.reason).toBe("stop_loss");
    expect(result.stop).toBe(950_000_000n);
  });

  it("arms trailing stop once peak reaches +15% and exits 5% below peak", () => {
    const entry = 1_000_000_000n;
    const peak = 1_200_000_000n;
    const armed = exitAt(entry, peak, 1_150_000_000n, 5, 15, 5);
    expect(armed.trailing).toBe(true);
    expect(armed.exit).toBe(false);
    expect(armed.stop).toBe(1_140_000_000n);

    const triggered = exitAt(entry, peak, 1_140_000_000n, 5, 15, 5);
    expect(triggered.trailing).toBe(true);
    expect(triggered.exit).toBe(true);
    expect(triggered.reason).toBe("trailing_stop");
  });
});

describe("settlement balance accounting", () => {
  it("computes exact lamport and token unit deltas", () => {
    expect(tokenUnits(123_456_789n, 6)).toBe("123.456789");
    const wallet = "Wallet1111111111111111111111111111111111111";
    const mint = "Mint111111111111111111111111111111111111111";
    const delta = walletDelta(
      {
        err: null,
        fee: 5000,
        preBalances: [2_000_000_000],
        postBalances: [1_500_000_000],
        preTokenBalances: [],
        postTokenBalances: [
          { owner: wallet, mint, uiTokenAmount: { amount: "5000000", decimals: 6 } },
        ],
      },
      wallet,
      mint,
    );
    expect(delta.failed).toBe(false);
    expect(delta.sol).toBe(-500_000_000n);
    expect(delta.tokens).toBe(5_000_000n);
    expect(delta.fee).toBe(5000n);
  });
});
