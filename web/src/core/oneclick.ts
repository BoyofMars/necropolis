/**
 * Checks on a live NEAR Intents 1Click quote, run in the browser before
 * anything is signed.
 *
 * 1Click signs every quote with its manager key (ed25519). The signed message
 * covers the request (assets, amount, recipient, refund address, deadline)
 * and the answer (amounts, deposit address, the address's own deadline). A
 * quote changed anywhere between 1Click and the wallet, our server included,
 * fails the signature, and a quote for something other than what the user
 * asked for fails the comparisons below.
 *
 * The signed format follows @defuse-protocol/one-click-sdk-typescript 0.1.26
 * (`verifyQuoteSignature`), rebuilt here so the check needs no extra package.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";
import { isEvmAddress, isSolanaAddress } from "./chains";
import { cashoutDestination, type CashoutDestinationId } from "./intents";

/** 1Click's quote-signing key, as published in its SDK. */
export const ONE_CLICK_PUBLIC_KEY = "ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc";

export interface OneClickQuoteRequest {
  dry: boolean;
  swapType: string;
  slippageTolerance: number;
  originAsset: string;
  depositType: string;
  destinationAsset: string;
  amount: string;
  refundTo: string;
  refundType: string;
  recipient: string;
  recipientType: string;
  deadline: string;
  quoteWaitingTimeMs?: number;
  referral?: string;
  virtualChainRecipient?: string;
  virtualChainRefundRecipient?: string;
  customRecipientMsg?: string;
  [extra: string]: unknown;
}

export interface OneClickQuote {
  amountIn: string;
  amountInFormatted: string;
  amountInUsd: string;
  minAmountIn: string;
  amountOut: string;
  amountOutFormatted: string;
  amountOutUsd: string;
  minAmountOut: string;
  depositAddress?: string;
  depositMemo?: string;
  deadline?: string;
  timeWhenInactive?: string;
  timeEstimate?: number;
  refundFee?: string;
  withdrawFee?: string;
}

/** A 1Click quote response, exactly as 1Click sent it. */
export interface OneClickQuoteResponse {
  correlationId?: string;
  quote: OneClickQuote;
  quoteRequest: OneClickQuoteRequest;
  signature: string;
  timestamp: string;
}

/** JSON with keys sorted at every level and undefined values dropped, as json-stable-stringify writes it. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableStringify(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

function signedRequest(r: OneClickQuoteRequest) {
  return {
    dry: r.dry,
    swapType: r.swapType,
    slippageTolerance: r.slippageTolerance,
    originAsset: r.originAsset,
    depositType: r.depositType,
    destinationAsset: r.destinationAsset,
    amount: r.amount,
    refundTo: r.refundTo,
    refundType: r.refundType,
    recipient: r.recipient,
    recipientType: r.recipientType,
    deadline: r.deadline,
    quoteWaitingTimeMs: r.quoteWaitingTimeMs || undefined,
    referral: r.referral || undefined,
    virtualChainRecipient: r.virtualChainRecipient || undefined,
    virtualChainRefundRecipient: r.virtualChainRefundRecipient || undefined,
    customRecipientMsg: r.customRecipientMsg || undefined,
  };
}

function signedQuote(q: OneClickQuote, dry: boolean) {
  const amounts = {
    amountIn: q.amountIn,
    amountInFormatted: q.amountInFormatted,
    amountInUsd: q.amountInUsd,
    minAmountIn: q.minAmountIn,
    amountOut: q.amountOut,
    amountOutFormatted: q.amountOutFormatted,
    amountOutUsd: q.amountOutUsd,
    minAmountOut: q.minAmountOut,
  };
  if (dry) return amounts;
  return {
    ...amounts,
    depositAddress: q.depositAddress || undefined,
    depositMemo: q.depositMemo || undefined,
    deadline: q.deadline || undefined,
    timeWhenInactive: q.timeWhenInactive || undefined,
    timeEstimate: q.timeEstimate || undefined,
    refundFee: q.refundFee || undefined,
    withdrawFee: q.withdrawFee || undefined,
  };
}

/** The message 1Click signs: base58(sha256(stable JSON of request, quote and timestamp)). */
export function quoteHash(r: OneClickQuoteResponse): string {
  const data = stableStringify({ ...signedRequest(r.quoteRequest), ...signedQuote(r.quote, r.quoteRequest.dry), timestamp: r.timestamp });
  return bs58.encode(sha256(new TextEncoder().encode(data)));
}

function ed25519Bytes(s: string): Uint8Array {
  return bs58.decode(s.startsWith("ed25519:") ? s.slice("ed25519:".length) : s);
}

export function verifyQuoteSignature(r: OneClickQuoteResponse, publicKey = ONE_CLICK_PUBLIC_KEY): boolean {
  try {
    return ed25519.verify(ed25519Bytes(r.signature), new TextEncoder().encode(quoteHash(r)), ed25519Bytes(publicKey));
  } catch {
    return false;
  }
}

/** What the user asked for, to hold a live quote against. */
export interface CashoutIntent {
  originAsset: string;
  to: CashoutDestinationId;
  /** Base units of the coin being sold. */
  amount: string;
  recipient: string;
  refundTo: string;
}

export interface QuoteCheck {
  label: string;
  ok: boolean;
}

const sameAddress = (a: string, b: string) => (a.startsWith("0x") ? a.toLowerCase() === b.toLowerCase() : a === b);

/** How long before the deadline a deposit should still start, so it lands in time. */
export const DEADLINE_MARGIN_MS = 90_000;

/**
 * Every check a live quote must pass before the wallet is asked to sign.
 * `publicKey` is only for tests.
 */
export function checkLiveQuote(r: OneClickQuoteResponse, want: CashoutIntent, nowMs = Date.now(), publicKey = ONE_CLICK_PUBLIC_KEY): QuoteCheck[] {
  const req = r.quoteRequest;
  const q = r.quote;
  const dest = cashoutDestination(want.to);
  // The request's deadline is when the quoted price lapses. The quote's own `deadline` (and
  // `timeWhenInactive`) come 72 hours later: how long the address stays open, for refunds.
  const deadline = Date.parse(req.deadline);
  return [
    { label: "Signed by NEAR Intents 1Click", ok: verifyQuoteSignature(r, publicKey) },
    {
      label: "A live quote with its own deposit address",
      ok:
        req.dry === false &&
        !!q.depositAddress &&
        !q.depositMemo &&
        req.swapType === "EXACT_INPUT" &&
        req.depositType === "ORIGIN_CHAIN" &&
        req.recipientType === "DESTINATION_CHAIN" &&
        req.refundType === "ORIGIN_CHAIN",
    },
    { label: `Swaps this coin into ${dest.label}`, ok: req.originAsset === want.originAsset && req.destinationAsset === dest.assetId },
    { label: "For exactly the amount you chose", ok: req.amount === want.amount && q.amountIn === want.amount },
    { label: "Pays the recipient you entered", ok: sameAddress(req.recipient, want.recipient) },
    { label: "Refunds to the wallet you send from", ok: sameAddress(req.refundTo, want.refundTo) },
    { label: "Still open long enough to send", ok: Number.isFinite(deadline) && deadline - nowMs > DEADLINE_MARGIN_MS },
  ];
}

/** NEAR account ids: implicit (64 hex) or named. Eth-implicit ids are EVM addresses. */
const NEAR_ACCOUNT = /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;

/** Why `address` can't receive USDC on `to`, or null if it can. */
export function recipientProblem(to: CashoutDestinationId, address: string): string | null {
  const a = address.trim();
  if (!a) return "Enter where the USDC should go.";
  const dest = cashoutDestination(to);
  if (to === "usdc-sol") return isSolanaAddress(a) ? null : "That isn't a Solana address.";
  if (to === "usdc-near") return NEAR_ACCOUNT.test(a) || isEvmAddress(a) ? null : "That isn't a NEAR account id.";
  return isEvmAddress(a) ? null : `That isn't an address on ${dest.chain}.`;
}

/** 1Click's swap states, from `GET /v0/status`. */
export type SwapStatus = "PENDING_DEPOSIT" | "KNOWN_DEPOSIT_TX" | "PROCESSING" | "SUCCESS" | "INCOMPLETE_DEPOSIT" | "REFUNDED" | "FAILED";

export function isFinalStatus(s: SwapStatus): boolean {
  return s === "SUCCESS" || s === "REFUNDED" || s === "FAILED";
}

export interface SwapProgress {
  status: SwapStatus;
  updatedAt: string | null;
  amountInFormatted: string | null;
  amountOutFormatted: string | null;
  refundedAmountFormatted: string | null;
  originTxs: string[];
  destinationTxs: string[];
}
