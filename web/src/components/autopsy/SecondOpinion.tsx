"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { StepLoader } from "@/components/StepLoader";
import { CONDITION_STYLE, ConditionTag, cx, Panel } from "@/components/ui";
import { shortAddress } from "@/core/chains";
import { allPassed, checkProof, NEAR_AI_DOCS, type ProofChecks, type SecondOpinion as Opinion } from "@/core/nearai";
import { api } from "@/lib/api";

const STEPS = [
  "Checking NEAR AI's enclave against Intel's certificates",
  "Sending the evidence to the model inside the enclave",
  "Fetching the enclave's signature",
  "Checking the signature against the exact bytes",
];

const CODE = "https://github.com/BoyofMars/necropolis/blob/main/web/src";

const CHECK_NAMES: Record<keyof ProofChecks, string> = {
  hashes: "exact bytes",
  signature: "signature",
  signer: "attested key",
  bindsKeyAndNonce: "key and nonce in the quote",
  config: "measured configuration",
  runtimeLog: "runtime log",
  notDebug: "not in debug mode",
};

function Mark({ ok }: { ok: boolean }) {
  return ok ? (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--alive)" strokeWidth="3" aria-label="passed" className="mt-0.5 shrink-0">
      <path d="M5 12l5 5L20 7" />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--danger)" strokeWidth="3" aria-label="failed" className="mt-0.5 shrink-0">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/**
 * A second opinion from an AI coroner on NEAR AI Cloud, signed inside a
 * hardware enclave, with every check shown and re-runnable in the browser.
 * Asks only when the visitor presses the button.
 */
export function SecondOpinion({ chain, address, symbol }: { chain: string; address: string; symbol: string }) {
  const [asked, setAsked] = useState(false);
  const [recheck, setRecheck] = useState<ProofChecks | "running" | null>(null);
  const q = useQuery({
    queryKey: ["second-opinion", chain, address],
    queryFn: () => api<Opinion>(`/api/second-opinion/${chain}/${encodeURIComponent(address)}`),
    enabled: asked,
    staleTime: Infinity,
    retry: 0,
  });
  const r = q.data;
  if (r?.status === "off") return null;

  return (
    <Panel className="p-6">
      <div id="second-opinion" className="scroll-mt-24" />
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-display text-2xl text-bone">Second opinion</h2>
        <span className="text-xs text-bone-4">NEAR AI, in a sealed enclave</span>
      </div>
      <p className="mt-2 text-sm text-bone-2">
        Our death model is a fixed formula. For a second opinion, an AI coroner reads the same evidence inside a hardware enclave on NEAR AI
        Cloud and signs its answer there, so you can check that nobody, us included, wrote or changed it.
      </p>

      {!asked ? (
        <div className="mt-4">
          <button
            type="button"
            onClick={() => setAsked(true)}
            className="h-10 rounded-[10px] border border-line-strong px-4 text-sm font-semibold text-bone hover:border-bone-3"
          >
            Ask NEAR AI about ${symbol}
          </button>
          <p className="mt-2 text-xs text-bone-4">Sends this token&rsquo;s public market numbers to NEAR AI Cloud. Nothing about you.</p>
        </div>
      ) : q.isLoading ? (
        <StepLoader steps={STEPS} pace={2600} className="mt-4" />
      ) : q.isError ? (
        <div className="mt-4 flex items-center justify-between gap-3 rounded-[12px] border border-line bg-loam-2 p-4">
          <p className="text-sm text-bone-3">{(q.error as Error).message}</p>
          <button onClick={() => q.refetch()} className="shrink-0 text-sm text-ember hover:underline">
            Try again
          </button>
        </div>
      ) : r?.status === "ok" ? (
        <Verdict r={r} recheck={recheck} onRecheck={async () => {
          setRecheck("running");
          setRecheck(await checkProof(r.proof));
        }} />
      ) : null}
    </Panel>
  );
}

function Verdict({
  r,
  recheck,
  onRecheck,
}: {
  r: Extract<Opinion, { status: "ok" }>;
  recheck: ProofChecks | "running" | null;
  onRecheck: () => void;
}) {
  const v = r.verdict;
  const c = r.checks;
  const key = shortAddress(r.proof.signature.signing_address, 6, 4);
  const enclave = r.proof.attested.source === "model" ? "the model's GPU enclave" : "NEAR AI's gateway enclave";
  const rows: [boolean, string][] = [
    [c.hashes, "The signature covers the exact request we sent and the exact reply we got."],
    [c.signature, `Signed by key ${key} (Ethereum-style, EIP-191).`],
    [c.signer, `That key belongs to ${enclave}, attested before we asked.`],
    [c.intel, `Intel signed the enclave's TDX quote: certificate chain to the Intel SGX Root CA${c.intel ? "" : ` (${c.intelReason ?? "failed"})`}.`],
    [c.bindsKeyAndNonce, "The quote binds that key to a fresh random nonce of ours, so it isn't a replay."],
    [c.config && c.runtimeLog, "The enclave's measured configuration and runtime log match the quote."],
    [c.notDebug, "The enclave is not in debug mode, so its host can't read its memory."],
  ];
  const done = recheck && recheck !== "running" ? recheck : null;
  const failed = done ? (Object.keys(CHECK_NAMES) as (keyof ProofChecks)[]).filter((k) => !done[k]).map((k) => CHECK_NAMES[k]) : [];
  const total = Object.keys(CHECK_NAMES).length;

  return (
    <div className="mt-4 space-y-4">
      <div className="rounded-[12px] border border-line bg-loam-2 p-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <ConditionTag condition={v.condition} />
          <span className={cx("text-xs", v.agree ? "text-bone-3" : "text-fading")}>
            {v.agree ? "Agrees with our model" : `Disagrees: our model says ${CONDITION_STYLE[r.ours.condition].label.toLowerCase()}`}
          </span>
          <span className="text-xs text-bone-4">· {v.confidence} confidence</span>
        </div>
        <p className="mt-2 text-sm text-bone-2">&ldquo;{v.reasoning}&rdquo;</p>
        <p className="mt-2 text-xs text-bone-4">
          {r.proof.model} · asked {new Date(r.askedAt).toLocaleString()}
        </p>
      </div>

      <div>
        <h3 className={cx("text-sm font-semibold", r.verified ? "text-alive" : "text-fading")}>
          {r.verified ? "Verified: signed inside an attested enclave" : "Not fully verified"}
        </h3>
        <ul className="mt-2 space-y-1.5">
          {rows.map(([ok, label]) => (
            <li key={label} className="flex gap-2 text-sm text-bone-2">
              <Mark ok={ok} />
              <span>{label}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <button type="button" onClick={onRecheck} disabled={recheck === "running"} className="text-ember hover:underline disabled:opacity-60">
          {recheck === "running" ? "Re-checking…" : "Re-check in your browser"}
        </button>
        <button
          type="button"
          onClick={() => download(`necropolis-second-opinion-${r.symbol}.json`, { ...r.proof, checks: r.checks })}
          className="text-ember hover:underline"
        >
          Download the proof
        </button>
      </div>
      {done && (
        <p className={cx("text-xs", allPassed(done) ? "text-alive" : "text-fading")} aria-live="polite">
          Your browser re-ran {total} checks: {total - failed.length} passed{failed.length ? ` (failed: ${failed.join(", ")})` : ""}. It
          recomputed both hashes, recovered the signer and read the quote itself. Intel&rsquo;s certificate chain is checked on our server.
        </p>
      )}

      <p className="text-xs text-bone-4">
        An opinion, not a ruling: graves rise or stay buried by the contract&rsquo;s terms, never by AI. Not checked here: Intel&rsquo;s
        platform patch status, certificate revocation and NVIDIA&rsquo;s GPU evidence.{" "}
        <a href={NEAR_AI_DOCS} target="_blank" rel="noreferrer" className="text-ember hover:underline">
          NEAR AI verification
        </a>{" "}
        ·{" "}
        <a href={`${CODE}/server/nearai.ts`} target="_blank" rel="noreferrer" className="text-ember hover:underline">
          Our code
        </a>
      </p>
    </div>
  );
}
