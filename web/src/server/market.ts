/**
 * The coroner's side of MPC-read markets.
 *
 * For a plot bound to a Raydium CPMM pool, the coroner doesn't report
 * liquidity, price or market cap. It hands the contract its copies of four
 * Solana accounts (pool, both vaults, the token's mint) and an anchor
 * transaction. The contract computes the numbers and asks the NEAR MPC network
 * to read the same accounts. If the MPC network sees a different state (the
 * pool traded in between, or the copies were wrong), nothing is applied.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { marketAnchor } from "@/core/foreignTx";
import type { ContractChain } from "@/core/near";
import { testPool } from "@/core/testnet";
import { solanaRpcUrl } from "./providers";
import { callContractRaw, parseEvents } from "./sexton";

/** Raydium CPMM PoolState offsets (see contract/src/market.rs). */
const OFF = { vaultA: 72, vaultB: 104, mintA: 168, mintB: 200 };

/** Testnet pools created by scripts/create-test-pool.ts. */
export const knownPool = (chain: ContractChain, symbol: string) => testPool(chain, symbol);

function conn(chain: ContractChain) {
  return new Connection(solanaRpcUrl(chain as "sol" | "sol-devnet"), "finalized");
}

/** Read the four accounts at `finalized`, the commitment the MPC network reads at. */
export async function readPoolAccounts(chain: ContractChain, pool: string, token: string) {
  const c = conn(chain);
  const poolKey = new PublicKey(pool);
  const info = await c.getAccountInfo(poolKey, "finalized");
  if (!info) throw new Error("pool account not found");
  const d = info.data;
  const key = (at: number) => new PublicKey(d.subarray(at, at + 32));
  const tokenKey = new PublicKey(token);
  const tokenIsA = key(OFF.mintA).equals(tokenKey);
  if (!tokenIsA && !key(OFF.mintB).equals(tokenKey)) throw new Error("pool does not trade this token");
  const keys = [poolKey, key(tokenIsA ? OFF.vaultA : OFF.vaultB), key(tokenIsA ? OFF.vaultB : OFF.vaultA), tokenKey];
  const { value } = await c.getMultipleAccountsInfoAndContext(keys, "finalized");
  return {
    keys: keys.map((k) => k.toBase58()),
    accounts: value.map((a, i) => {
      if (!a) throw new Error(`account ${keys[i].toBase58()} not found`);
      return { owner: a.owner.toBase58(), data: Buffer.from(a.data).toString("base64") };
    }),
    quoteMint: key(tokenIsA ? OFF.mintB : OFF.mintA).toBase58(),
  };
}

/** The MPC request's anchor: a transaction finalized in the last minute, the pool's own if it has one. */
async function anchorTx(chain: ContractChain, pool: string): Promise<string> {
  const c = conn(chain);
  const recent = (address: string) => c.getSignaturesForAddress(new PublicKey(address), { limit: 20 }, "finalized");
  return marketAnchor(await c.getSlot("finalized"), pool, recent);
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
 * `observation` are ignored by the contract. Retries once if the pool moved
 * between our read and the MPC network's.
 */
export async function observeMarket(plotId: string, chain: ContractChain, token: string, pool: string, observation: MarketObservation) {
  let last: { nearTx: string; verified: boolean; events: ReturnType<typeof parseEvents> } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const [{ accounts }, anchor] = await Promise.all([readPoolAccounts(chain, pool, token), anchorTx(chain, pool)]);
    const res = await callContractRaw("observe_market", { plot_id: plotId, observation, pool, anchor_tx: anchor, accounts }, 300);
    const events = parseEvents(res.logs);
    if (res.failure) {
      const m = JSON.stringify(res.failure);
      throw new Error(m.match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? "NEAR rejected the market reading");
    }
    last = { nearTx: res.hash, verified: events.some((e) => e.event === "market_verified"), events };
    if (last.verified) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return last!;
}
