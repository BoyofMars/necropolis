/**
 * Cash-out through NEAR Intents: the parts both the server and the browser need.
 *
 * A rising pays a grave's owner in the coin itself. If the coin is listed on
 * NEAR Intents, one deposit can swap that payout into USDC on another chain,
 * settled by NEAR's solver network. Token pages show dry-run quotes to anyone,
 * and a holder can take a live one and send from their own wallet.
 */

export type CashoutDestinationId = "usdc-sol" | "usdc-base" | "usdc-near" | "usdc-arb";

export interface CashoutDestination {
  id: CashoutDestinationId;
  chain: string;
  label: string;
  /** NEAR Intents asset id of the USDC it pays out in. */
  assetId: string;
  decimals: number;
  /** Block explorer page for a transaction on this chain. */
  txUrl: (hash: string) => string;
}

export const CASHOUT_DESTINATIONS: CashoutDestination[] = [
  { id: "usdc-sol", chain: "Solana", label: "USDC on Solana", assetId: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near", decimals: 6, txUrl: (h) => `https://solscan.io/tx/${h}` },
  { id: "usdc-base", chain: "Base", label: "USDC on Base", assetId: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near", decimals: 6, txUrl: (h) => `https://base.blockscout.com/tx/${h}` },
  { id: "usdc-near", chain: "NEAR", label: "USDC on NEAR", assetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", decimals: 6, txUrl: (h) => `https://nearblocks.io/txns/${h}` },
  { id: "usdc-arb", chain: "Arbitrum", label: "USDC on Arbitrum", assetId: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near", decimals: 6, txUrl: (h) => `https://arbitrum.blockscout.com/tx/${h}` },
];

export const CASHOUT_SIZES_USD = [50, 100, 1000];
export const CASHOUT_DEFAULT_USD = 100;
export const CASHOUT_MAX_USD = 10_000;

/**
 * A listed Solana memecoin to point testnet pages at, so a quote is one click
 * away. BOME quoted at every size above in December 2026; WIF and TRUMP ran out
 * of solver liquidity past about $100.
 */
export const CASHOUT_EXAMPLE = { chain: "sol", address: "ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82", symbol: "BOME" } as const;

export function isCashoutDestination(v: string): v is CashoutDestinationId {
  return CASHOUT_DESTINATIONS.some((d) => d.id === v);
}

export function cashoutDestination(id: CashoutDestinationId): CashoutDestination {
  return CASHOUT_DESTINATIONS.find((d) => d.id === id)!;
}

/** Token amount worth `usd` at `price`, in base units. Keeps six decimals of precision, then pads. */
export function baseUnitsForUsd(usd: number, price: number, decimals: number): bigint {
  if (!(usd > 0) || !(price > 0) || !Number.isFinite(usd / price)) return 0n;
  const scale = Math.min(decimals, 6);
  const scaled = Math.floor((usd / price) * 10 ** scale);
  if (!Number.isFinite(scaled) || scaled <= 0) return 0n;
  return BigInt(scaled) * 10n ** BigInt(decimals - scale);
}

export type CashoutQuote =
  | {
      status: "quoted";
      symbol: string;
      destination: CashoutDestinationId;
      sellAmount: number;
      sellUsd: number;
      receiveAmount: number;
      receiveUsd: number;
      /** The least the swap may pay after 1% slippage. */
      minReceiveAmount: number;
      seconds: number;
      /** Everything lost between the coin's value and the USDC received: fees, spread and price impact. */
      costPct: number;
      quotedAt: string;
    }
  | { status: "testnet" | "unlisted" | "no-route"; message: string };
