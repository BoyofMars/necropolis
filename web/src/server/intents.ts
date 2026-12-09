/**
 * NEAR Intents 1Click: cash-out quotes and swaps for a token.
 *
 * Two kinds of quote:
 * - Dry quotes (`dry: true`) price a payout. Nothing is reserved and no
 *   deposit address is issued, so they use placeholder addresses.
 * - Live quotes issue a deposit address for one swap, to the recipient and
 *   refund address the user entered. The browser checks 1Click's signature on
 *   the quote and sends from the user's own wallet; this server never holds
 *   the coin and never signs anything.
 *
 * No 1Click API key: keyless quotes carry 1Click's extra 0.25% fee, which is
 * inside the amounts every quote shows.
 */
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { createPublicClient, erc20Abi, http, type Hex } from "viem";
import { base } from "viem/chains";
import { isEvmAddress, isSolanaAddress, normalizeToken, type ChainId } from "@/core/chains";
import {
  baseUnitsForUsd,
  cashoutDestination,
  isCashoutDestination,
  type CashoutDestinationId,
  type CashoutQuote,
} from "@/core/intents";
import { recipientProblem, verifyQuoteSignature, type OneClickQuoteResponse, type SwapProgress, type SwapStatus } from "@/core/oneclick";
import { BurialError } from "./burial";
import { cached, getJson, ProviderError, throttle } from "./http";
import { solanaRpcUrl } from "./providers";

const API = "https://1click.chaindefuser.com/v0";
const PROVIDER = "NEAR Intents";
const UA = "necropolis/0.1";

/** A request we refuse, with a message the user can act on. */
export class CashoutError extends BurialError {}

/** Our chain ids to 1Click blockchain ids. Testnets are never listed. */
const ORIGIN: Partial<Record<ChainId, string>> = { sol: "sol", base: "base" };

/** How long a live quote's deposit address stays open. */
const LIVE_DEADLINE_MS = 20 * 60_000;

/** Format-valid placeholders for a dry quote, per chain family. */
const PLACEHOLDER = {
  solana: "3dowrH8pUtmCzKR8DwsK9rHq2gBGqiV8FTzK2tZA45Mx",
  evm: "0x8887B645A0F15CE7AC5DCd01b0385c0740131C43",
  near: "0".repeat(64),
};
const RECIPIENT: Record<CashoutDestinationId, string> = {
  "usdc-sol": PLACEHOLDER.solana,
  "usdc-base": PLACEHOLDER.evm,
  "usdc-arb": PLACEHOLDER.evm,
  "usdc-near": PLACEHOLDER.near,
};

interface OneClickToken {
  assetId: string;
  decimals: number;
  blockchain: string;
  symbol: string;
  price: number;
  contractAddress?: string;
}

function tokens(): Promise<OneClickToken[]> {
  return cached("1click:tokens", 5 * 60_000, async () => {
    await throttle(PROVIDER, 30);
    return getJson<OneClickToken[]>(PROVIDER, `${API}/tokens`, { timeoutMs: 8_000 });
  });
}

/** The NEAR Intents listing for a token, if it has one. EVM addresses match case-insensitively. */
export async function findListing(chain: ChainId, address: string): Promise<OneClickToken | null> {
  const origin = ORIGIN[chain];
  if (!origin) return null;
  const evm = chain === "base";
  const want = evm ? address.toLowerCase() : address;
  const list = await tokens();
  return list.find((t) => t.blockchain === origin && t.contractAddress && (evm ? t.contractAddress.toLowerCase() : t.contractAddress) === want) ?? null;
}

/** Call 1Click. Returns the status and parsed body; network failures become ProviderErrors. */
async function oneClick(path: string, init: { method: "GET" | "POST"; body?: unknown; timeoutMs?: number }): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  await throttle(PROVIDER, 30);
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: init.method,
      signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
      cache: "no-store",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": UA },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (e) {
    const name = (e as Error).name;
    throw new ProviderError(PROVIDER, name === "TimeoutError" || name === "AbortError" ? "timed out" : (e as Error).message);
  }
  return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const sentence = (m: unknown, fallback: string) => (typeof m === "string" && m ? m.replace(/\.?$/, ".") : fallback);

async function dryQuote(origin: OneClickToken, amount: bigint, to: CashoutDestinationId): Promise<CashoutQuote> {
  const dest = cashoutDestination(to);
  const { ok, status, body } = await oneClick("/quote", {
    method: "POST",
    body: {
      dry: true,
      swapType: "EXACT_INPUT",
      slippageTolerance: 100,
      originAsset: origin.assetId,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: dest.assetId,
      amount: amount.toString(),
      refundTo: origin.blockchain === "sol" ? PLACEHOLDER.solana : PLACEHOLDER.evm,
      refundType: "ORIGIN_CHAIN",
      recipient: RECIPIENT[to],
      recipientType: "DESTINATION_CHAIN",
      deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
    },
  });
  if (status === 400) return { status: "no-route", message: sentence(body.message, "No route for this size right now.") };
  const r = body as unknown as Partial<OneClickQuoteResponse>;
  if (!ok || !r.quote) throw new ProviderError(PROVIDER, `HTTP ${status}`, status);
  const q = r.quote;
  const sellUsd = Number(q.amountInUsd);
  const receiveUsd = Number(q.amountOutUsd);
  return {
    status: "quoted",
    symbol: origin.symbol.replace(/^\$/, ""),
    destination: to,
    sellAmount: Number(q.amountInFormatted),
    sellUsd,
    receiveAmount: Number(q.amountOutFormatted),
    receiveUsd,
    minReceiveAmount: Number(q.minAmountOut) / 10 ** dest.decimals,
    seconds: q.timeEstimate ?? 0,
    costPct: sellUsd > 0 ? Math.max(0, ((sellUsd - receiveUsd) / sellUsd) * 100) : 0,
    quotedAt: r.timestamp ?? new Date().toISOString(),
  };
}

/** What `usd` worth of this token would pay out as USDC on `to`, if NEAR Intents can route it. */
export async function cashoutQuote(chain: ChainId, address: string, usd: number, to: CashoutDestinationId): Promise<CashoutQuote> {
  if (!ORIGIN[chain]) {
    return { status: "testnet", message: "NEAR Intents runs on mainnet. Testnet coins aren't listed." };
  }
  const ref = normalizeToken(chain, address);
  const listing = await findListing(chain, ref.address);
  if (!listing || !(listing.price > 0)) {
    return { status: "unlisted", message: "This coin isn't listed on NEAR Intents, so there's no cash-out route. A payout still lands as the coin itself." };
  }
  const amount = baseUnitsForUsd(usd, listing.price, listing.decimals);
  if (amount <= 0n) return { status: "no-route", message: "That amount is too small to quote." };
  return cached(`1click:quote:${listing.assetId}:${usd}:${to}`, 30_000, () => dryQuote(listing, amount, to));
}

// ------------------------------------------------------------------ live

function mainnetChain(chain: unknown): "sol" | "base" {
  if (chain === "sol" || chain === "base") return chain;
  throw new CashoutError("Cashing out runs on Solana and Base mainnet only. NEAR Intents doesn't list testnet coins.", "MAINNET_ONLY");
}

function walletOn(chain: "sol" | "base", address: unknown, what: string): string {
  const a = typeof address === "string" ? address.trim() : "";
  if (chain === "sol" ? isSolanaAddress(a) : isEvmAddress(a)) return chain === "base" ? a.toLowerCase() : a;
  throw new CashoutError(`${what} must be a ${chain === "sol" ? "Solana" : "Base"} address.`, "BAD_ADDRESS");
}

function baseUnits(v: unknown): bigint {
  if (typeof v !== "string" || !/^\d{1,40}$/.test(v) || BigInt(v) <= 0n) throw new CashoutError("Choose an amount to cash out.", "BAD_AMOUNT");
  return BigInt(v);
}

export interface LiveQuoteInput {
  chain?: unknown;
  token?: unknown;
  amount?: unknown;
  to?: unknown;
  recipient?: unknown;
  refundTo?: unknown;
}

/**
 * A live quote: 1Click issues a deposit address for this one swap. Returned
 * exactly as 1Click signed it, so the browser can check the signature itself.
 */
export async function liveQuote(input: LiveQuoteInput): Promise<OneClickQuoteResponse> {
  const chain = mainnetChain(input.chain);
  if (typeof input.token !== "string") throw new CashoutError("Which coin?", "BAD_TOKEN");
  const ref = normalizeToken(chain, input.token);
  const amount = baseUnits(input.amount);
  if (typeof input.to !== "string" || !isCashoutDestination(input.to)) throw new CashoutError("Choose where the USDC should land.", "BAD_DESTINATION");
  const to = input.to;
  const recipient = typeof input.recipient === "string" ? input.recipient.trim() : "";
  const problem = recipientProblem(to, recipient);
  if (problem) throw new CashoutError(problem, "BAD_RECIPIENT");
  const refundTo = walletOn(chain, input.refundTo, "The refund address");

  const listing = await findListing(chain, ref.address);
  if (!listing) throw new CashoutError("This coin isn't listed on NEAR Intents, so there's no cash-out route.", "UNLISTED");

  const { ok, status, body } = await oneClick("/quote", {
    method: "POST",
    timeoutMs: 20_000,
    body: {
      dry: false,
      swapType: "EXACT_INPUT",
      slippageTolerance: 100,
      originAsset: listing.assetId,
      depositType: "ORIGIN_CHAIN",
      destinationAsset: cashoutDestination(to).assetId,
      amount: amount.toString(),
      refundTo,
      refundType: "ORIGIN_CHAIN",
      recipient,
      recipientType: "DESTINATION_CHAIN",
      deadline: new Date(Date.now() + LIVE_DEADLINE_MS).toISOString(),
    },
  });
  if (status === 400) throw new CashoutError(sentence(body.message, "NEAR Intents has no route for this swap right now."), "NO_ROUTE");
  const r = body as unknown as OneClickQuoteResponse;
  if (!ok || !r.quote?.depositAddress || !r.quoteRequest || !r.signature) throw new ProviderError(PROVIDER, `HTTP ${status}`, status);
  // The browser checks this too; refusing here keeps a bad quote from ever reaching it.
  if (!verifyQuoteSignature(r)) throw new CashoutError("NEAR Intents sent a quote whose signature doesn't check out. Nothing was sent.", "BAD_SIGNATURE", 502);
  return r;
}

function solConn() {
  return new Connection(solanaRpcUrl("sol"), "confirmed");
}

function baseClient() {
  return createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL) });
}

export interface Holding {
  chain: "sol" | "base";
  token: string;
  decimals: number;
  /** Base units the wallet can send in one transfer. */
  balance: string;
  solana?: { tokenProgram: string; source: string; blockhash: string; lastValidBlockHeight: number };
}

/**
 * What a wallet holds of a coin on mainnet, and for Solana what the browser
 * needs to build the transfer: the token program, the account to send from
 * and a fresh blockhash.
 */
export interface HoldingInput {
  chain?: unknown;
  token?: unknown;
  owner?: unknown;
}

export async function holding(input: HoldingInput): Promise<Holding> {
  const chain = mainnetChain(input.chain);
  if (typeof input.token !== "string") throw new CashoutError("Which coin?", "BAD_TOKEN");
  const ref = normalizeToken(chain, input.token);
  const owner = walletOn(chain, input.owner, "The wallet");
  try {
    if (chain === "sol") {
      const conn = solConn();
      const mint = new PublicKey(ref.address);
      const [mintInfo, accounts, latest] = await Promise.all([
        conn.getAccountInfo(mint),
        conn.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint }),
        conn.getLatestBlockhash("confirmed"),
      ]);
      if (!mintInfo) throw new CashoutError("This mint doesn't exist on Solana mainnet.", "NO_MINT");
      const program = mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
      const largest = accounts.value
        .map((a) => ({ pubkey: a.pubkey, amount: BigInt(a.account.data.parsed.info.tokenAmount.amount as string) }))
        .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))[0];
      return {
        chain,
        token: ref.address,
        decimals: mintInfo.data[44],
        balance: (largest?.amount ?? 0n).toString(),
        solana: {
          tokenProgram: program.toBase58(),
          source: largest?.pubkey.toBase58() ?? getAssociatedTokenAddressSync(mint, new PublicKey(owner), true, program).toBase58(),
          blockhash: latest.blockhash,
          lastValidBlockHeight: latest.lastValidBlockHeight,
        },
      };
    }
    const client = baseClient();
    const [decimals, balance] = await Promise.all([
      client.readContract({ address: ref.address as Hex, abi: erc20Abi, functionName: "decimals" }),
      client.readContract({ address: ref.address as Hex, abi: erc20Abi, functionName: "balanceOf", args: [owner as Hex] }),
    ]);
    return { chain, token: ref.address, decimals, balance: balance.toString() };
  } catch (e) {
    if (e instanceof CashoutError) throw e;
    throw new ProviderError(chain === "sol" ? "Solana RPC" : "Base RPC", (e as Error).message);
  }
}

const TRANSFER_CHECKED = 12;
const ALLOWED_PROGRAMS = [ComputeBudgetProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];

/**
 * Check a signed Solana transaction is a deposit to `depositAddress` and
 * nothing else: compute-budget, token-account creation and one checked
 * transfer into the deposit address's token account. Returns the problem, or
 * null. Keeps this endpoint from relaying arbitrary transactions.
 */
export function depositProblem(tx: Transaction, depositAddress: string): string | null {
  if (!tx.feePayer || !tx.signatures.some((s) => s.publicKey.equals(tx.feePayer!) && s.signature)) return "The transaction isn't signed by its fee payer.";
  const transfers = tx.instructions.filter((ix) => (ix.programId.equals(TOKEN_PROGRAM_ID) || ix.programId.equals(TOKEN_2022_PROGRAM_ID)) && ix.data[0] === TRANSFER_CHECKED);
  if (tx.instructions.some((ix) => !ALLOWED_PROGRAMS.some((p) => p.equals(ix.programId)))) return "The transaction calls programs a deposit doesn't need.";
  if (transfers.length !== 1 || tx.instructions.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId)).length > 2) return "A deposit is one token transfer.";
  const [, mint, destination] = transfers[0].keys.map((k) => k.pubkey);
  if (!mint || !destination) return "Malformed transfer.";
  const want = getAssociatedTokenAddressSync(mint, new PublicKey(depositAddress), true, transfers[0].programId);
  return destination.equals(want) ? null : "The transfer doesn't go to the quote's deposit address.";
}

/** Tell 1Click about a deposit so it starts at once. Best effort: 1Click also watches the chain. */
export async function submitDeposit(depositAddress: string, txHash: string): Promise<void> {
  await oneClick("/deposit/submit", { method: "POST", body: { depositAddress, txHash } }).catch(() => undefined);
}

/** Below this, a wallet can't cover the fee plus a new token account's rent (about 0.002 SOL). */
const MIN_FEE_LAMPORTS = 2_500_000;

/**
 * A readable reason from a failed Solana send, for the person whose wallet
 * signed it. Public RPCs often say only "simulation failed", so the fee
 * payer's SOL balance, when known, explains the commonest cause.
 */
export function sendFailure(m: string, feePayerLamports: number | null = null): string {
  if (/no record of a prior credit|insufficient lamports|insufficient funds for (fee|rent)/i.test(m) || (feePayerLamports !== null && feePayerLamports < MIN_FEE_LAMPORTS)) {
    return "Your wallet doesn't have enough SOL for the network fee (keep about 0.003 SOL). Nothing was sent.";
  }
  if (/insufficient funds/i.test(m)) return "Your wallet holds less of this coin than the quote sends. Nothing was sent.";
  if (/blockhash not found|block height exceeded/i.test(m)) return "The transfer expired before it reached Solana. Get a new quote and try again.";
  const detail = (/Message: ([^\n]+)/.exec(m)?.[1] ?? m.split("\n")[0]).replace(/^Transaction simulation failed:?\s*/, "").replace(/[.\s]+$/, "");
  return detail ? `Solana refused the transfer: ${detail}. Nothing was sent.` : "Solana's simulation refused the transfer. Nothing was sent.";
}

/**
 * Broadcast a signed Solana deposit to mainnet and wait for it to confirm,
 * then tell 1Click. The wallet signed it; we only relay it.
 */
export interface BroadcastInput {
  tx?: unknown;
  depositAddress?: unknown;
  lastValidBlockHeight?: unknown;
}

export async function broadcastDeposit(input: BroadcastInput): Promise<{ signature: string }> {
  const depositAddress = walletOn("sol", input.depositAddress, "The deposit address");
  if (typeof input.tx !== "string" || input.tx.length > 4000) throw new CashoutError("Malformed transaction.", "BAD_TX");
  let tx: Transaction;
  try {
    tx = Transaction.from(Buffer.from(input.tx, "base64"));
  } catch {
    throw new CashoutError("Malformed transaction.", "BAD_TX");
  }
  const problem = depositProblem(tx, depositAddress);
  if (problem) throw new CashoutError(problem, "NOT_A_DEPOSIT");
  const conn = solConn();
  let signature: string;
  try {
    signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
  } catch (e) {
    const lamports = await conn.getBalance(tx.feePayer!).catch(() => null);
    throw new CashoutError(sendFailure((e as Error).message ?? "", lamports), "SEND_FAILED");
  }
  const lastValidBlockHeight = typeof input.lastValidBlockHeight === "number" ? input.lastValidBlockHeight : undefined;
  if (lastValidBlockHeight && tx.recentBlockhash) {
    const confirmed = await Promise.race([
      conn.confirmTransaction({ signature, blockhash: tx.recentBlockhash, lastValidBlockHeight }, "confirmed").then((r) => r.value),
      new Promise<null>((r) => setTimeout(() => r(null), 40_000)),
    ]).catch(() => null);
    if (confirmed?.err) throw new CashoutError("The transfer failed on Solana. Nothing left your wallet except the network fee.", "TX_FAILED");
  }
  await submitDeposit(depositAddress, signature);
  return { signature };
}

export interface SubmitInput {
  depositAddress?: unknown;
  txHash?: unknown;
}

/** Tell 1Click about a Base deposit the wallet broadcast itself. */
export async function submitEvmDeposit(input: SubmitInput): Promise<{ ok: true }> {
  const depositAddress = walletOn("base", input.depositAddress, "The deposit address");
  if (typeof input.txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(input.txHash)) throw new CashoutError("Malformed transaction hash.", "BAD_TX");
  await submitDeposit(depositAddress, input.txHash);
  return { ok: true };
}

interface StatusTx {  hash: string;
}

/** Where a swap stands, from 1Click. */
export interface StatusInput {
  depositAddress?: unknown;
}

export async function swapStatus(input: StatusInput): Promise<SwapProgress> {
  const a = typeof input.depositAddress === "string" ? input.depositAddress.trim() : "";
  if (!isSolanaAddress(a) && !isEvmAddress(a)) throw new CashoutError("That isn't a deposit address.", "BAD_ADDRESS");
  const { ok, status, body } = await oneClick(`/status?depositAddress=${encodeURIComponent(a)}`, { method: "GET" });
  if (status === 404) throw new CashoutError("NEAR Intents doesn't know that deposit address.", "NOT_FOUND", 404);
  if (!ok || typeof body.status !== "string") throw new ProviderError(PROVIDER, `HTTP ${status}`, status);
  const d = (body.swapDetails ?? {}) as Record<string, unknown>;
  const hashes = (v: unknown) => (Array.isArray(v) ? (v as StatusTx[]).map((t) => t?.hash).filter((h): h is string => typeof h === "string") : []);
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    status: body.status as SwapStatus,
    updatedAt: str(body.updatedAt),
    amountInFormatted: str(d.amountInFormatted),
    amountOutFormatted: str(d.amountOutFormatted),
    refundedAmountFormatted: str(d.refundedAmountFormatted),
    originTxs: hashes(d.originChainTxHashes),
    destinationTxs: hashes(d.destinationChainTxHashes),
  };
}
