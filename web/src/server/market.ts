/**
 * The coroner's side of MPC-read markets.
 *
 * For a plot bound to a market, the coroner doesn't report liquidity, price
 * or market cap. It hands the contract its copies of the market's accounts
 * (a pool, its vaults and the token's mint, or a pump.fun bonding curve and
 * the mint, plus Pyth's SOL/USD account when the quote is SOL) and an anchor
 * transaction. The contract computes the numbers and asks the NEAR MPC
 * network to read the same accounts. If the MPC network sees a different
 * state (the market traded in between, or the copies were wrong), nothing is
 * applied.
 *
 * The v1 contract reads Raydium CPMM pools only; v2 reads every venue in
 * `core/venues.ts`, and waits for a quorum of coroners before it asks.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { marketAnchor } from "@/core/foreignTx";
import { isV2Contract, registry, type ContractChain, type PlotJson } from "@/core/near";
import { testPool } from "@/core/testnet";
import {
  PUMP_CURVE_PROGRAM,
  VENUE_PROGRAMS,
  bondingCurve,
  marketLayout,
  migrationPool,
  solUsdFeedAccount,
  type SolanaCluster,
  type Venue,
} from "@/core/venues";
import { solanaRpcUrl } from "./providers";
import { callContractRaw, parseEvents, type ContractCall } from "./sexton";

/** Testnet pools created by scripts/create-test-pool.ts. */
export const knownPool = (chain: ContractChain, symbol: string) => testPool(chain, symbol);

function cluster(chain: ContractChain): SolanaCluster {
  if (chain !== "sol" && chain !== "sol-devnet") throw new Error("MPC-read markets are Solana-only");
  return chain;
}

function conn(chain: ContractChain) {
  return new Connection(solanaRpcUrl(cluster(chain)), "finalized");
}

/** The market's venue and the accounts the contract reads for it. */
async function layout(chain: ContractChain, market: string, token: string) {
  const info = await conn(chain).getAccountInfo(new PublicKey(market), "finalized");
  if (!info) throw new Error("market account not found");
  const venue: Venue | undefined = VENUE_PROGRAMS[cluster(chain)][info.owner.toBase58()];
  if (!venue) throw new Error("market is not owned by a supported venue program");
  return marketLayout(venue, market, info.data, token);
}

/** Read the market's accounts at `finalized`, the commitment the MPC network reads at, in the contract's order. */
export async function readMarketAccounts(chain: ContractChain, market: string, token: string) {
  const l = await layout(chain, market, token);
  if (l.graduated) throw new Error("this bonding curve has graduated: read its PumpSwap pool");
  const priceFeed = l.solQuoted ? solUsdFeedAccount() : null;
  const keys = priceFeed ? [...l.keys, priceFeed] : l.keys;
  const { value } = await conn(chain).getMultipleAccountsInfoAndContext(
    keys.map((k) => new PublicKey(k)),
    "finalized",
  );
  return {
    venue: l.venue,
    keys,
    accounts: value.map((a, i) => {
      if (!a) throw new Error(`account ${keys[i]} not found`);
      return { owner: a.owner.toBase58(), data: Buffer.from(a.data).toString("base64") };
    }),
    quoteMint: l.quoteMint,
    priceFeed,
  };
}

/**
 * The market a token's readings come from now. A bound market stays, unless
 * it is a pump.fun bonding curve that graduated: then its PumpSwap migration
 * pool, the one market the contract accepts in its place. An unbound token
 * is looked up on pump.fun: its live curve, else the pool it migrated to.
 */
export async function currentMarket(chain: ContractChain, token: string, bound: string | null): Promise<string | null> {
  if (bound) {
    const l = await layout(chain, bound, token);
    return l.graduated ? migrationPool(token, l.quoteMint) : bound;
  }
  const c = conn(chain);
  const curve = bondingCurve(token);
  const info = await c.getAccountInfo(new PublicKey(curve), "finalized");
  if (!info || info.owner.toBase58() !== PUMP_CURVE_PROGRAM) return null;
  const l = marketLayout("PumpCurve", curve, info.data, token);
  if (!l.graduated) return curve;
  const pool = migrationPool(token, l.quoteMint);
  return (await c.getAccountInfo(new PublicKey(pool), "finalized")) ? pool : null;
}

/**
 * The market a plot's next reading comes from: its bound market (or the pool
 * its bonding curve graduated to), a test pool, or, on v2, the token's
 * pump.fun market. Null for a plot read from a simulated market, and for Base
 * plots, which have no MPC-read market.
 */
export async function plotMarket(plot: Pick<PlotJson, "id" | "chain" | "token" | "symbol">): Promise<string | null> {
  if (!plot.chain.startsWith("sol")) return null;
  const binding = await registry.poolBinding(plot.id);
  if (binding) return currentMarket(plot.chain, plot.token, binding.pool);
  return knownPool(plot.chain, plot.symbol) ?? ((await isV2Contract()) ? await currentMarket(plot.chain, plot.token, null) : null);
}

/** The MPC request's anchor: a transaction finalized in the last minute, the market's own if it has one. */
async function anchorTx(chain: ContractChain, market: string): Promise<string> {
  const c = conn(chain);
  const recent = (address: string) => c.getSignaturesForAddress(new PublicKey(address), { limit: 20 }, "finalized");
  return marketAnchor(await c.getSlot("finalized"), market, recent);
}

export interface MarketObservation {
  t: string;
  price_usd_e18: string;
  market_cap_usd: string;
  liquidity_usd: string;
  volume_24h_usd: string;
  traders_24h: number;
  flagged_share_bps: number;
  sources: number;
}

/**
 * Submit an MPC-verified market reading. Liquidity, price and market cap in
 * `observation` are ignored by the contract. Retries once if the market moved
 * between our read and the MPC network's. `awaiting` means the v2 contract
 * kept the report until more coroners report the same moment.
 */
export async function observeMarket(
  plotId: string,
  chain: ContractChain,
  token: string,
  market: string,
  observation: MarketObservation,
  call: ContractCall = callContractRaw,
) {
  let last: { nearTx: string; verified: boolean; awaiting: boolean; events: ReturnType<typeof parseEvents> } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const [{ accounts, priceFeed }, anchor] = await Promise.all([readMarketAccounts(chain, market, token), anchorTx(chain, market)]);
    const args = {
      plot_id: plotId,
      observation,
      pool: market,
      anchor_tx: anchor,
      accounts,
      // v2 only, and only for SOL-quoted markets, which v1 never reads
      ...(priceFeed ? { price_feed: priceFeed } : {}),
    };
    const res = await call("observe_market", args, 300);
    const events = parseEvents(res.logs);
    if (res.failure) {
      const m = JSON.stringify(res.failure);
      const why = m.match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? "NEAR rejected the market reading";
      // keep the tx: a timed-out MPC read still ran (and logged) the contract's side
      throw Object.assign(new Error(why), { nearTx: res.hash });
    }
    last = {
      nearTx: res.hash,
      verified: events.some((e) => e.event === "market_verified"),
      awaiting: events.some((e) => e.event === "awaiting_quorum"),
      events,
    };
    if (last.verified || last.awaiting) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return last!;
}
