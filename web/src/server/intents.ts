/**
 * NEAR Intents 1Click: dry-run cash-out quotes for a token's payout.
 *
 * We only ever ask for `dry: true` quotes. Nothing is reserved, signed or sent,
 * no deposit address is issued and no API key is needed. The quote API still
 * requires a recipient and a refund address in the right format, so we pass
 * placeholders; a dry quote never moves anything to them.
 */
import { normalizeToken, type ChainId } from "@/core/chains";
import { baseUnitsForUsd, cashoutDestination, type CashoutDestinationId, type CashoutQuote } from "@/core/intents";
import { cached, getJson, ProviderError, throttle } from "./http";

const API = "https://1click.chaindefuser.com/v0";
const PROVIDER = "NEAR Intents";

/** Our chain ids to 1Click blockchain ids. Testnets are never listed. */
const ORIGIN: Partial<Record<ChainId, string>> = { sol: "sol", base: "base" };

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

interface OneClickQuote {
  quote: {
    amountInFormatted: string;
    amountInUsd: string;
    amountOutFormatted: string;
    amountOutUsd: string;
    minAmountOut: string;
    timeEstimate: number;
  };
  timestamp: string;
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

async function dryQuote(origin: OneClickToken, amount: bigint, to: CashoutDestinationId): Promise<CashoutQuote> {
  const dest = cashoutDestination(to);
  const refundTo = origin.blockchain === "sol" ? PLACEHOLDER.solana : PLACEHOLDER.evm;
  await throttle(PROVIDER, 30);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  let res: Response;
  try {
    res = await fetch(`${API}/quote`, {
      method: "POST",
      signal: ctrl.signal,
      cache: "no-store",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": "necropolis/0.1" },
      body: JSON.stringify({
        dry: true,
        swapType: "EXACT_INPUT",
        slippageTolerance: 100,
        originAsset: origin.assetId,
        depositType: "ORIGIN_CHAIN",
        destinationAsset: dest.assetId,
        amount: amount.toString(),
        refundTo,
        refundType: "ORIGIN_CHAIN",
        recipient: RECIPIENT[to],
        recipientType: "DESTINATION_CHAIN",
        deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
      }),
    });
  } catch (e) {
    throw new ProviderError(PROVIDER, (e as Error).name === "AbortError" ? "timed out" : (e as Error).message);
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as Partial<OneClickQuote> & { message?: string };
  if (res.status === 400) {
    return { status: "no-route", message: body.message ? body.message.replace(/\.?$/, ".") : "No route for this size right now." };
  }
  if (!res.ok || !body.quote) throw new ProviderError(PROVIDER, `HTTP ${res.status}`, res.status);
  const q = body.quote;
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
    seconds: q.timeEstimate,
    costPct: sellUsd > 0 ? Math.max(0, ((sellUsd - receiveUsd) / sellUsd) * 100) : 0,
    quotedAt: body.timestamp ?? new Date().toISOString(),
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
