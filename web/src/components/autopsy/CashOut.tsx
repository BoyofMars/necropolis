"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { cx, Panel } from "@/components/ui";
import {
  CASHOUT_DEFAULT_USD,
  CASHOUT_DESTINATIONS,
  CASHOUT_EXAMPLE,
  CASHOUT_SIZES_USD,
  cashoutDestination,
  type CashoutDestinationId,
  type CashoutQuote,
} from "@/core/intents";
import { api } from "@/lib/api";
import { compact, usd as fmtUsd } from "@/lib/format";
import { LiveCashOut } from "./LiveCashOut";

const MAINNET = new Set(["sol", "base"]);

function amount(n: number): string {
  if (!Number.isFinite(n)) return "—";
  return n >= 10_000 ? compact(n) : n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 2 : 4 });
}

function usdc(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onClick}
      className={cx("rounded-full border px-3 py-1.5 text-sm", on ? "border-bone-3 bg-loam-3 text-bone" : "border-line text-bone-3 hover:text-bone")}
    >
      {children}
    </button>
  );
}

/**
 * What a rising's payout could become: a dry-run NEAR Intents quote from this
 * coin to USDC on another chain, for anyone. A holder can then take a live
 * quote and send from their own wallet (LiveCashOut).
 */
export function CashOut({ chain, address, symbol }: { chain: string; address: string; symbol: string }) {
  const mainnet = MAINNET.has(chain);
  const [size, setSize] = useState(CASHOUT_DEFAULT_USD);
  const [to, setTo] = useState<CashoutDestinationId>(chain === "base" ? "usdc-base" : "usdc-sol");
  const q = useQuery({
    queryKey: ["cashout", chain, address, size, to],
    queryFn: () =>
      api<CashoutQuote>(`/api/intents/quote?chain=${chain}&address=${encodeURIComponent(address)}&usd=${size}&to=${to}`),
    enabled: mainnet,
    staleTime: 30_000,
    retry: 0,
    placeholderData: keepPreviousData,
  });
  const r = q.data;
  const dest = cashoutDestination(to);
  const listed = r && r.status !== "unlisted";

  return (
    <Panel className="p-6">
      <div id="cash-out" className="scroll-mt-24" />
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-display text-2xl text-bone">Cash out</h2>
        <span className="text-xs text-bone-4">via NEAR Intents</span>
      </div>

      {!mainnet ? (
        <>
          <p className="mt-2 text-sm text-bone-2">
            When a grave rises, its 80% lands in the owner&rsquo;s wallet as the coin itself. On mainnet, a coin listed on NEAR Intents can
            then be swapped to USDC on Solana, Base, NEAR or Arbitrum in one deposit, settled by NEAR&rsquo;s solver network.
          </p>
          <p className="mt-2 text-sm text-bone-3">Test bags live on devnet, where NEAR Intents doesn&rsquo;t run.</p>
          <Link href={`/token/${CASHOUT_EXAMPLE.chain}/${CASHOUT_EXAMPLE.address}#cash-out`} className="mt-3 inline-block text-sm text-ember hover:underline">
            See a live quote for ${CASHOUT_EXAMPLE.symbol} →
          </Link>
        </>
      ) : (
        <>
          <p className="mt-2 text-sm text-bone-2">
            When a grave rises, its 80% lands in the owner&rsquo;s wallet as ${symbol} itself.{" "}
            {r?.status === "unlisted"
              ? `$${symbol} isn't listed on NEAR Intents, so there's no one-step route to a stablecoin. Sell it wherever it still trades.`
              : r
                ? `$${symbol} is listed on NEAR Intents, so one deposit can swap it to USDC on Solana, Base, NEAR or Arbitrum, settled by NEAR's solver network.`
                : `If $${symbol} is listed on NEAR Intents, one deposit can swap it to USDC on another chain, settled by NEAR's solver network.`}
          </p>

          {(!r || listed) && (
            <div className="mt-4 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Amount to cash out">
                <span className="w-7 text-xs text-bone-4">Size</span>
                {CASHOUT_SIZES_USD.map((s) => (
                  <Chip key={s} on={size === s} onClick={() => setSize(s)}>
                    ${s.toLocaleString("en-US")}
                  </Chip>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Receive USDC on">
                <span className="w-7 text-xs text-bone-4">To</span>
                {CASHOUT_DESTINATIONS.map((d) => (
                  <Chip key={d.id} on={to === d.id} onClick={() => setTo(d.id)}>
                    {d.chain}
                  </Chip>
                ))}
              </div>
            </div>
          )}

          <div className={cx("mt-4 rounded-[12px] border border-line bg-loam-2 p-4 transition-opacity", q.isFetching && "opacity-60")} aria-live="polite">
            {q.isLoading ? (
              <p className="text-sm text-bone-3">Asking NEAR Intents solvers for a quote…</p>
            ) : q.isError ? (
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-bone-3">{(q.error as Error).message}</p>
                <button onClick={() => q.refetch()} className="shrink-0 text-sm text-ember hover:underline">
                  Try again
                </button>
              </div>
            ) : r?.status === "quoted" ? (
              <dl className="space-y-3 text-sm">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-bone-4">You&rsquo;d send</dt>
                  <dd className="text-right tabular text-bone">
                    {amount(r.sellAmount)} ${r.symbol} <span className="text-bone-4">· {fmtUsd(r.sellUsd, { precise: true })}</span>
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-bone-4">You&rsquo;d get</dt>
                  <dd className="text-right">
                    <span className="font-display text-xl tabular text-bone">{usdc(r.receiveAmount)} USDC</span>
                    <span className="block text-xs text-bone-3">
                      on {dest.chain} · at least {usdc(r.minReceiveAmount)}
                    </span>
                  </dd>
                </div>
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-line pt-3 text-xs text-bone-3">
                  <span className="whitespace-nowrap">Arrives in about {r.seconds} s</span>
                  <span>Costs {r.costPct.toFixed(2)}% in fees, spread and price impact</span>
                </div>
              </dl>
            ) : r?.status === "unlisted" ? (
              <p className="text-sm text-bone-3">
                Not listed.{" "}
                <Link href={`/token/${CASHOUT_EXAMPLE.chain}/${CASHOUT_EXAMPLE.address}#cash-out`} className="text-ember hover:underline">
                  See a listed coin: ${CASHOUT_EXAMPLE.symbol} →
                </Link>
              </p>
            ) : r ? (
              <p className="text-sm text-bone-3">
                No route at this size right now. {r.message} {r.status === "no-route" && size > CASHOUT_SIZES_USD[0] ? "Try a smaller amount." : ""}
              </p>
            ) : null}
          </div>

          <p className={cx("mt-3 text-xs text-bone-4", r?.status === "unlisted" && "hidden")}>
            A dry-run quote from NEAR Intents 1Click{r?.status === "quoted" ? `, ${new Date(r.quotedAt).toLocaleTimeString()}` : ""}. Nothing is
            signed, reserved or sent, and Necropolis takes no cut. Mainnet only.
          </p>

          {listed && (chain === "sol" || chain === "base") && <LiveCashOut chain={chain} token={address} symbol={symbol} defaultTo={to} />}
        </>
      )}
    </Panel>
  );
}
