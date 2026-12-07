/**
 * Where a Solana token trades, as the v2 contract reads it (mirrors
 * `contract/src/market.rs`). Pure: no RPC. Given a market account, this says
 * which accounts the contract wants, in its order, so the coroner can hand it
 * the same copies the NEAR MPC network will read.
 *
 *  - a pool (Raydium CPMM, Raydium AMM v4, PumpSwap): [pool, token vault, quote vault, token mint]
 *  - a pump.fun bonding curve: [curve, token mint]
 *  - a SOL-quoted market appends Pyth's SOL/USD price account
 */
import { PublicKey } from "@solana/web3.js";

export type Venue = "RaydiumCpmm" | "RaydiumAmmV4" | "PumpSwap" | "PumpCurve";
export type SolanaCluster = "sol" | "sol-devnet";

export const WSOL = "So11111111111111111111111111111111111111112";
export const PUMP_CURVE_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_SWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** Pyth's push oracle: owns the address of each sponsored price feed account. */
const PYTH_PUSH_ORACLE = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
export const SOL_USD_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/** The programs the contract accepts by default (`default_market_config`). */
export const VENUE_PROGRAMS: Record<SolanaCluster, Record<string, Venue>> = {
  sol: {
    CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "RaydiumCpmm",
    "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "RaydiumAmmV4",
    [PUMP_SWAP_PROGRAM]: "PumpSwap",
    [PUMP_CURVE_PROGRAM]: "PumpCurve",
  },
  "sol-devnet": {
    DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb: "RaydiumCpmm",
    HWy1jotHpo6UqeQxx49dpYYdQB8wj9Qk9MdxwjLvDHB8: "RaydiumAmmV4",
    [PUMP_SWAP_PROGRAM]: "PumpSwap",
    [PUMP_CURVE_PROGRAM]: "PumpCurve",
  },
};

export const VENUE_NAMES: Record<Venue, string> = {
  RaydiumCpmm: "Raydium CPMM pool",
  RaydiumAmmV4: "Raydium AMM v4 pool",
  PumpSwap: "PumpSwap pool",
  PumpCurve: "pump.fun bonding curve",
};

/** Where each pool layout keeps its two mints and two vaults. */
const POOL_LAYOUT: Record<Exclude<Venue, "PumpCurve">, { mints: [number, number]; vaults: [number, number] }> = {
  RaydiumCpmm: { mints: [168, 200], vaults: [72, 104] },
  RaydiumAmmV4: { mints: [400, 432], vaults: [336, 368] },
  PumpSwap: { mints: [43, 75], vaults: [139, 171] },
};

/** pump.fun curves record their quote mint from this offset on; older ones are SOL-paired. */
const CURVE_QUOTE_AT = 83;
const CURVE_COMPLETE_AT = 48;

export interface MarketLayout {
  venue: Venue;
  /** the market's accounts the contract reads, in its order (without the SOL/USD feed) */
  keys: string[];
  quoteMint: string;
  /** a SOL-quoted market must also send Pyth's SOL/USD account */
  solQuoted: boolean;
  /** a bonding curve that completed: its coin now trades in its PumpSwap migration pool */
  graduated: boolean;
}

const pda = (seeds: Uint8Array[], program: string) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58();
const bytes = (key: string) => new PublicKey(key).toBytes();
const text = (s: string) => new TextEncoder().encode(s);
const shardZero = () => new Uint8Array([0, 0]);

/** The token's pump.fun bonding curve: `["bonding-curve", mint]`. */
export const bondingCurve = (mint: string) => pda([text("bonding-curve"), bytes(mint)], PUMP_CURVE_PROGRAM);

/** The PumpSwap pool pump.fun migrates a graduated coin to (`market::migration_pool`). */
export function migrationPool(mint: string, quote = WSOL): string {
  const authority = pda([text("pool-authority"), bytes(mint)], PUMP_CURVE_PROGRAM);
  return pda([text("pool"), shardZero(), bytes(authority), bytes(mint), bytes(quote)], PUMP_SWAP_PROGRAM);
}

/** Pyth's sponsored SOL/USD price account (shard 0). */
export function solUsdFeedAccount(): string {
  const feed = Uint8Array.from(SOL_USD_FEED_ID.match(/../g)!.map((h) => parseInt(h, 16)));
  return pda([shardZero(), feed], PYTH_PUSH_ORACLE);
}

/** Which accounts the contract reads for the market account `market` (owned by `venue`'s program). */
export function marketLayout(venue: Venue, market: string, data: Uint8Array, token: string): MarketLayout {
  const key = (at: number) => {
    if (data.length < at + 32) throw new Error(`not a ${VENUE_NAMES[venue]} account`);
    return new PublicKey(data.subarray(at, at + 32)).toBase58();
  };
  if (venue === "PumpCurve") {
    if (bondingCurve(token) !== market) throw new Error("not this token's bonding curve");
    if (data.length <= CURVE_COMPLETE_AT) throw new Error("not a pump.fun bonding curve account");
    const recorded = data.length >= CURVE_QUOTE_AT + 32 && data.subarray(CURVE_QUOTE_AT, CURVE_QUOTE_AT + 32).some((b) => b !== 0);
    const quoteMint = recorded ? key(CURVE_QUOTE_AT) : WSOL;
    return { venue, keys: [market, token], quoteMint, solQuoted: quoteMint === WSOL, graduated: data[CURVE_COMPLETE_AT] !== 0 };
  }
  const l = POOL_LAYOUT[venue];
  const mints = [key(l.mints[0]), key(l.mints[1])];
  const t = mints.indexOf(token);
  if (t < 0) throw new Error("pool does not trade this token");
  const q = 1 - t;
  const vaults = [key(l.vaults[0]), key(l.vaults[1])];
  return { venue, keys: [market, vaults[t], vaults[q], token], quoteMint: mints[q], solQuoted: mints[q] === WSOL, graduated: false };
}
