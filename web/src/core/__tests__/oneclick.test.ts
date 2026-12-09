import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { cashoutDestination } from "../intents";
import { checkLiveQuote, quoteHash, recipientProblem, stableStringify, verifyQuoteSignature, type OneClickQuoteResponse } from "../oneclick";
import dryQuote from "./fixtures/oneclick-dry-quote.json";

const USDC_SOL = cashoutDestination("usdc-sol").assetId;
const USDC_BASE = cashoutDestination("usdc-base").assetId;
const WALLET = "3dowrH8pUtmCzKR8DwsK9rHq2gBGqiV8FTzK2tZA45Mx";
const RECIPIENT = "0x8887B645A0F15CE7AC5DCd01b0385c0740131C43";

/** A live quote signed by a test key, shaped like 1Click's. */
function liveQuote(over: Partial<OneClickQuoteResponse["quoteRequest"]> = {}, quoteOver: Partial<OneClickQuoteResponse["quote"]> = {}) {
  const secret = ed25519.utils.randomSecretKey();
  const pub = `ed25519:${bs58.encode(ed25519.getPublicKey(secret))}`;
  const r: OneClickQuoteResponse = {
    correlationId: "test",
    timestamp: "2026-12-09T15:00:00.000Z",
    signature: "",
    quoteRequest: {
      dry: false,
      depositMode: "SIMPLE",
      swapType: "EXACT_INPUT",
      slippageTolerance: 100,
      originAsset: USDC_SOL,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: USDC_BASE,
      amount: "25000000",
      refundTo: WALLET,
      refundType: "ORIGIN_CHAIN",
      recipient: RECIPIENT,
      recipientType: "DESTINATION_CHAIN",
      deadline: "2026-12-09T15:20:00.000Z",
      ...over,
    },
    quote: {
      amountIn: "25000000",
      amountInFormatted: "25.0",
      amountInUsd: "25.0",
      minAmountIn: "25000000",
      amountOut: "24990000",
      amountOutFormatted: "24.99",
      amountOutUsd: "24.99",
      minAmountOut: "24740000",
      depositAddress: "9wZiympr3GJQrqHyHW7TPEpFApVx7S4ZAHwbfhzxqibN",
      deadline: "2026-12-09T15:20:00.000Z",
      timeWhenInactive: "2026-12-09T15:20:00.000Z",
      timeEstimate: 22,
      ...quoteOver,
    },
  };
  r.signature = `ed25519:${bs58.encode(ed25519.sign(new TextEncoder().encode(quoteHash(r)), secret))}`;
  return { r, pub };
}

const want = { originAsset: USDC_SOL, to: "usdc-base" as const, amount: "25000000", recipient: RECIPIENT, refundTo: WALLET };
const NOW = Date.parse("2026-12-09T15:05:00.000Z");

describe("1Click quote signatures", () => {
  it("accepts a real quote signed by 1Click", () => {
    expect(verifyQuoteSignature(dryQuote as OneClickQuoteResponse)).toBe(true);
  });

  it("refuses that quote once any signed field changes", () => {
    const r = structuredClone(dryQuote) as OneClickQuoteResponse;
    r.quoteRequest.recipient = "0x0000000000000000000000000000000000000001";
    expect(verifyQuoteSignature(r)).toBe(false);
    const s = structuredClone(dryQuote) as OneClickQuoteResponse;
    s.quote.amountOut = String(BigInt(s.quote.amountOut) + 1n);
    expect(verifyQuoteSignature(s)).toBe(false);
    expect(verifyQuoteSignature({ ...(dryQuote as OneClickQuoteResponse), signature: "ed25519:junk" })).toBe(false);
  });

  it("writes stable JSON: sorted keys, undefined dropped", () => {
    expect(stableStringify({ b: 1, a: { d: undefined, c: "x" }, e: [1, undefined] })).toBe('{"a":{"c":"x"},"b":1,"e":[1,null]}');
  });
});

describe("live quote checks", () => {
  it("passes a live quote for exactly what was asked", () => {
    const { r, pub } = liveQuote();
    expect(checkLiveQuote(r, want, NOW, pub).filter((c) => !c.ok)).toEqual([]);
  });

  it("catches a deposit address swapped after signing", () => {
    const { r, pub } = liveQuote();
    r.quote.depositAddress = "3dowrH8pUtmCzKR8DwsK9rHq2gBGqiV8FTzK2tZA45Mx";
    expect(checkLiveQuote(r, want, NOW, pub).find((c) => !c.ok)?.label).toBe("Signed by NEAR Intents 1Click");
  });

  it("catches a signed quote for someone else's recipient, refund, amount or asset", () => {
    const bad = (over: Parameters<typeof liveQuote>[0], q: Parameters<typeof liveQuote>[1] = {}) => {
      const { r, pub } = liveQuote(over, q);
      return checkLiveQuote(r, want, NOW, pub)
        .filter((c) => !c.ok)
        .map((c) => c.label);
    };
    expect(bad({ recipient: "0x0000000000000000000000000000000000000001" })).toEqual(["Pays the recipient you entered"]);
    expect(bad({ refundTo: "9wZiympr3GJQrqHyHW7TPEpFApVx7S4ZAHwbfhzxqibN" })).toEqual(["Refunds to the wallet you send from"]);
    expect(bad({ amount: "26000000" }, { amountIn: "26000000" })).toEqual(["For exactly the amount you chose"]);
    expect(bad({ destinationAsset: USDC_SOL })).toEqual(["Swaps this coin into USDC on Base"]);
    expect(bad({ dry: true })).toContain("A live quote with its own deposit address");
  });

  it("matches EVM recipients case-insensitively", () => {
    const { r, pub } = liveQuote({ recipient: RECIPIENT.toLowerCase() });
    expect(checkLiveQuote(r, want, NOW, pub).every((c) => c.ok)).toBe(true);
  });

  it("refuses a quote about to expire", () => {
    const { r, pub } = liveQuote();
    const late = Date.parse("2026-12-09T15:19:00.000Z");
    expect(checkLiveQuote(r, want, late, pub).filter((c) => !c.ok).map((c) => c.label)).toEqual(["Still open long enough to send"]);
  });
});

describe("recipients", () => {
  it("knows each destination's address format", () => {
    expect(recipientProblem("usdc-sol", WALLET)).toBeNull();
    expect(recipientProblem("usdc-sol", RECIPIENT)).toMatch(/Solana/);
    expect(recipientProblem("usdc-base", RECIPIENT)).toBeNull();
    expect(recipientProblem("usdc-arb", WALLET)).toMatch(/Arbitrum/);
    expect(recipientProblem("usdc-near", "alice.near")).toBeNull();
    expect(recipientProblem("usdc-near", "a".repeat(64))).toBeNull();
    expect(recipientProblem("usdc-near", "Alice.near")).toMatch(/NEAR/);
    expect(recipientProblem("usdc-base", " ")).toMatch(/Enter/);
  });
});
