import { describe, expect, it } from "vitest";
import {
  MAX_ANCHOR_AGE_SLOTS,
  SPL_TOKEN_PROGRAM,
  expectedPayloadHash,
  freshAnchor,
  marketAnchor,
  verifyArgs,
  type AnchorCandidate,
} from "@/core/foreignTx";
import { revivalPlan } from "@/core/revival";
import vector from "./fixtures/mpc-market-vector.json";

describe("MPC-read market", () => {
  it("encodes a four-account read exactly as the MPC network signed it live", () => {
    const req = { chain: "Solana" as const, txSignatureHex: vector.anchor, accountsHex: vector.keys, finality: "Finalized" as const };
    expect(expectedPayloadHash(req, vector.values)).toBe(vector.hash);
    const args = verifyArgs(req, vector.hash) as { request: { request: { Solana: { extractors: unknown[] } } } };
    expect(args.request.request.Solana.extractors).toHaveLength(4);
  });

  it("plans a revival: buy up to the target price, then add liquidity", () => {
    // the dead NGMI pool: $300 against 483.87M tokens
    const plan = revivalPlan({ quoteUsd: 300, tokenReserve: 483_870_968, priceUsd: 300 / 483_870_968 }, { priceUsd: 0.0006, quoteUsd: 60_000 });
    // constant product: quote after the buy = sqrt(k × p) ≈ $9,333
    expect(plan.buyUsd).toBeGreaterThan(9_000);
    expect(plan.buyUsd).toBeLessThan(9_100);
    expect(plan.depositUsd).toBeCloseTo(60_000 - Math.sqrt(300 * 483_870_968 * 0.0006), 3);
    expect(plan.tokensForDeposit).toBeCloseTo(plan.depositUsd / 0.0006, 0);
  });

  it("does not buy a pool that is already above the target price", () => {
    const plan = revivalPlan({ quoteUsd: 20_000, tokenReserve: 10_000_000, priceUsd: 0.002 }, { priceUsd: 0.0006, quoteUsd: 60_000 });
    expect(plan.buyUsd).toBe(0);
    expect(plan.depositUsd).toBe(40_000);
  });
});

describe("MPC read anchor", () => {
  // Live, 2026-12-09: the NGMI pool's newest transaction was its last trade on
  // 2026-11-10, 10,397,017 slots behind the finalized tip. Anchored on it, the
  // MPC network timed out; anchored on a Token-program transaction finalized
  // seconds earlier, it signed the same four accounts in 11 s.
  const TIP = 531_192_111;
  const POOL = "9qdP4ijxxWV36CEwzSEP11T7kop2hvYaRQsTezo9PPZn";
  const lastTrade = {
    signature: "2HKaKrgrdNTGJqRHrxNb5RtXESgdLSmcnZCdHQg8PDP71c29kc6ih9zCG1RuSapTvucpyuH7kzDDpG4qfpBvKX8W",
    slot: 520_795_094,
    err: null,
  };
  const freshTokenTx = {
    signature: "57Aasb7CXzn8scEH27nxkKwaUWaPcyznfv91zBi6ABbZaK2MHjtm8NhkF1c6EVYduxUhVzNWc3qYWYQmYVLUvohp",
    slot: 531_192_116,
    err: null,
  };
  /** getSignaturesForAddress, newest first, recording which addresses were asked */
  const rpc = (byAddress: Record<string, AnchorCandidate[]>) => {
    const asked: string[] = [];
    const recent = async (address: string) => {
      asked.push(address);
      return byAddress[address] ?? [];
    };
    return { asked, recent };
  };

  it("anchors an idle market's read on a fresh transaction, not its month-old last trade", async () => {
    const { recent } = rpc({ [POOL]: [lastTrade], [SPL_TOKEN_PROGRAM]: [freshTokenTx] });
    await expect(marketAnchor(TIP, POOL, recent)).resolves.toBe(freshTokenTx.signature);
  });

  it("anchors on the market's own newest transaction while it is fresh", async () => {
    const trade = (n: number, slot: number) => ({ signature: `trade-${n}`, slot, err: null });
    const { recent, asked } = rpc({ [POOL]: [trade(2, TIP - 10), trade(1, TIP - 40), lastTrade], [SPL_TOKEN_PROGRAM]: [freshTokenTx] });
    await expect(marketAnchor(TIP, POOL, recent)).resolves.toBe("trade-2");
    expect(asked).toEqual([POOL]);
  });

  it("never anchors on a failed transaction", async () => {
    const failed = { signature: "failed", slot: TIP - 1, err: { InstructionError: [0, { Custom: 1 }] } };
    const ok = { signature: "ok", slot: TIP - 20, err: null };
    const { recent } = rpc({ [POOL]: [failed, ok] });
    await expect(marketAnchor(TIP, POOL, recent)).resolves.toBe("ok");
  });

  it("takes a transaction newer than the tip it was measured against", () => {
    // the tip and the signatures come from separate RPC calls
    expect(freshAnchor(TIP, [freshTokenTx])).toBe(freshTokenTx.signature);
  });

  it("refuses to anchor when nothing was finalized in the last minute", async () => {
    const stale = { signature: "stale", slot: TIP - MAX_ANCHOR_AGE_SLOTS - 1, err: null };
    const { recent } = rpc({ [POOL]: [lastTrade], [SPL_TOKEN_PROGRAM]: [stale] });
    await expect(marketAnchor(TIP, POOL, recent)).rejects.toThrow(/no transaction finalized/);
  });
});
