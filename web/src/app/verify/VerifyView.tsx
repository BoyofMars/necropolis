"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { Button, Panel, cx } from "@/components/ui";
import { runChecks, summarize, type Check } from "@/core/verify";
import { V2_CONTRACT_ID, runV2Checks } from "@/core/verify-v2";
import { nearAccountUrl, nearTxUrl } from "@/core/near";
import refused from "../../../testnet-refused.json";

const ICON: Record<Check["status"], { glyph: string; cls: string; label: string }> = {
  pass: { glyph: "✓", cls: "border-alive/50 text-alive", label: "holds" },
  fail: { glyph: "✗", cls: "border-danger/50 text-danger", label: "fails" },
  note: { glyph: "·", cls: "border-fading/50 text-fading", label: "note" },
};

interface Refusal {
  attack: string;
  expected: string;
  tx: string;
}

/** One desk's checks: a score, a re-run button and every claim with how to check it by hand. */
function CheckPanel({ checks, loading, fetching, error, rows, onRerun, className }: {
  checks: Check[] | undefined;
  loading: boolean;
  fetching: boolean;
  error: Error | null;
  rows: number;
  onRerun: () => void;
  className?: string;
}) {
  const s = checks ? summarize(checks) : null;
  return (
    <Panel className={cx("overflow-hidden", className)}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4">
        <div className="font-display text-2xl text-bone tabular">
          {s ? (
            <>
              <span className={s.passed === s.total ? "text-alive" : "text-danger"}>{s.passed}</span>/{s.total} claims hold
              {s.notes > 0 && <span className="ml-2 font-sans text-sm text-bone-3">+ {s.notes === 1 ? "1 note" : `${s.notes} notes`}</span>}
            </>
          ) : error && !fetching ? (
            <span className="text-danger">Couldn&rsquo;t reach NEAR</span>
          ) : loading ? (
            "Checking…"
          ) : (
            "Waiting for the checks above…"
          )}
        </div>
        <Button size="sm" variant="ghost" disabled={fetching || (!checks && !error)} onClick={onRerun}>
          {fetching ? "Checking…" : "Run again"}
        </Button>
      </div>
      {error && !checks && !fetching && <p className="px-6 py-4 text-sm text-bone-3">{error.message}. A public RPC may be rate-limiting this browser: try again in a minute.</p>}
      <ul className="divide-y divide-line">
        {(checks ?? []).map((c) => (
          <li key={c.id} className="grid grid-cols-[28px_1fr] gap-3 px-6 py-4">
            <span
              aria-label={ICON[c.status].label}
              className={cx("mt-0.5 flex h-6 w-6 items-center justify-center rounded-full border text-sm font-bold", ICON[c.status].cls)}
            >
              {ICON[c.status].glyph}
            </span>
            <div className="min-w-0">
              <div className="font-semibold text-bone">{c.claim}</div>
              <div className="mt-0.5 text-sm text-bone-2">{c.detail}</div>
              <div className="mt-1 break-words font-mono text-[11px] text-bone-4">{c.how}</div>
              {c.link && (
                <a
                  href={c.link.href}
                  className="mt-1 inline-block text-xs text-ember hover:underline"
                  {...(c.link.href.startsWith("http") ? { target: "_blank", rel: "noreferrer" } : {})}
                >
                  {c.link.label} {c.link.href.startsWith("http") ? "↗" : "→"}
                </a>
              )}
            </div>
          </li>
        ))}
        {!checks &&
          (loading || !error) &&
          Array.from({ length: rows }, (_, i) => (
            <li key={i} className="px-6 py-4">
              <div className={cx("h-10", loading ? "skeleton" : "rounded-[8px] bg-loam-2/40")} />
            </li>
          ))}
      </ul>
    </Panel>
  );
}

/**
 * The judge desk. Runs the same checks as `npm run verify`, in the browser,
 * against public RPCs; then lists attacks we sent to the contract on testnet
 * and the transactions in which it refused them. v2's checks run after v1's,
 * so the two don't compete for the visitor's share of the public RPCs.
 */
export function VerifyView() {
  const q = useQuery({ queryKey: ["verify"], queryFn: runChecks, staleTime: 60_000, refetchOnWindowFocus: false });
  const v1Done = !q.isFetching && (q.isSuccess || q.isError);
  const q2 = useQuery({ queryKey: ["verify-v2"], queryFn: runV2Checks, enabled: v1Done, staleTime: 60_000, refetchOnWindowFocus: false, retry: false });
  const attacks = (refused as { refusals: Refusal[] }).refusals;

  return (
    <div className="mx-auto max-w-[960px] px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
      <div className="eyebrow">Judge desk</div>
      <h1 className="mt-2 font-display text-5xl leading-none text-bone sm:text-6xl">Don&rsquo;t trust us.</h1>
      <p className="mt-4 max-w-2xl text-lg text-bone-2">
        Every live claim in the README, re-checked right now by your browser from NEAR and Solana devnet. Addresses are re-derived
        offline. Nothing on this page asks our server anything.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <code className="rounded-[8px] border border-line bg-loam-2 px-3 py-1.5 font-mono text-sm text-bone-2">cd web &amp;&amp; npm run verify</code>
        <span className="text-sm text-bone-3">runs the same checks in a terminal.</span>
      </div>

      <CheckPanel
        className="mt-8"
        checks={q.data}
        loading={q.isFetching}
        fetching={q.isFetching}
        error={q.error}
        rows={6}
        onRerun={() => q.refetch()}
      />

      <Panel className="mt-6 overflow-hidden">
        <div className="border-b border-line px-6 py-4">
          <h2 className="font-display text-2xl text-bone">Attacks the contract refused</h2>
          <p className="mt-1 text-sm text-bone-3">
            We sent these straight to the contract on testnet, skipping our own server&rsquo;s checks, the way a malicious relayer would. Each link is the
            failed transaction on NEAR with the contract&rsquo;s own error.
          </p>
        </div>
        {attacks.length === 0 ? (
          <p className="px-6 py-4 text-sm text-bone-4">None recorded yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {attacks.map((a) => (
              <li key={a.tx} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-6 py-3">
                <div className="min-w-0">
                  <div className="text-sm text-bone">{a.attack}</div>
                  <div className="font-mono text-[11px] text-bone-4">refused: {a.expected}</div>
                </div>
                <a className="shrink-0 font-mono text-xs text-ember hover:underline" href={nearTxUrl(a.tx)} target="_blank" rel="noreferrer">
                  {a.tx.slice(0, 8)}… ↗
                </a>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <section aria-labelledby="v2-desk" className="mt-14">
        <div className="eyebrow">Since the hackathon</div>
        <h2 id="v2-desk" className="mt-2 font-display text-4xl leading-none text-bone">v2, checked the same way</h2>
        <p className="mt-3 max-w-2xl text-bone-2">
          v2 is the next contract: a coroner quorum, NEAR coins buried on NEAR, and raises into a one-time recipient. It runs on{" "}
          <a href={nearAccountUrl(V2_CONTRACT_ID)} target="_blank" rel="noreferrer" className="font-mono text-sm text-ember hover:underline">
            {V2_CONTRACT_ID}
          </a>
          , but this site still runs the locked contract above, and v2 isn&rsquo;t locked yet. These are the README&rsquo;s claims about it, read from the
          chain by your browser once the checks above finish.
        </p>
        <p className="mt-2 max-w-2xl text-sm text-bone-3">
          All four coroners are run by us for now, so the quorum shows how the contract combines reports, not independent operators.
        </p>
        <CheckPanel
          className="mt-6"
          checks={q2.data}
          loading={q2.isFetching}
          fetching={q2.isFetching}
          error={q2.error}
          rows={6}
          onRerun={() => q2.refetch()}
        />
      </section>

      <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <Link href="/proof" className="text-ember hover:underline">
          Re-derive a grave address step by step →
        </Link>
        <Link href="/bones" className="text-ember hover:underline">
          $BONES rules and every mint and burn →
        </Link>
      </div>
    </div>
  );
}
