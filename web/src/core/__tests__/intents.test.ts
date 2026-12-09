import { describe, expect, it } from "vitest";
import { baseUnitsForUsd, CASHOUT_DESTINATIONS, cashoutDestination, isCashoutDestination } from "../intents";

describe("NEAR Intents cash-out", () => {
  it("sizes a quote in base units from a dollar amount and a price", () => {
    // $250 of a 6-decimal coin at $0.125 is 2,000 tokens.
    expect(baseUnitsForUsd(250, 0.125, 6)).toBe(2_000_000_000n);
    // 9 decimals keep six of precision, then pad: $100 at $3 is 33.333333 tokens.
    expect(baseUnitsForUsd(100, 3, 9)).toBe(33_333_333_000n);
    // A sub-cent coin with 18 decimals: $50 at 2^-20 dollars is 52,428,800 tokens.
    expect(baseUnitsForUsd(50, 2 ** -20, 18)).toBe(52_428_800n * 10n ** 18n);
  });

  it("refuses sizes it can't price", () => {
    expect(baseUnitsForUsd(0, 1, 6)).toBe(0n);
    expect(baseUnitsForUsd(100, 0, 6)).toBe(0n);
    expect(baseUnitsForUsd(100, Number.NaN, 6)).toBe(0n);
    expect(baseUnitsForUsd(-5, 1, 6)).toBe(0n);
  });

  it("only knows its own destinations, all USDC", () => {
    expect(isCashoutDestination("usdc-near")).toBe(true);
    expect(isCashoutDestination("eth-mainnet")).toBe(false);
    for (const d of CASHOUT_DESTINATIONS) {
      expect(cashoutDestination(d.id).decimals).toBe(6);
      expect(d.assetId.startsWith("nep141:")).toBe(true);
    }
  });
});
