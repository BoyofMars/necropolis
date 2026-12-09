"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useSignMessage } from "wagmi";
import { Checks, Countdown, Tracking, type Sent } from "@/components/autopsy/LiveCashOut";
import { Button, Mono, Panel, cx } from "@/components/ui";
import { CHAINS, shortAddress, type ChainId } from "@/core/chains";
import { CASHOUT_DESTINATIONS, cashoutDestination, type CashoutDestinationId } from "@/core/intents";
import { CONTRACT_ID, nearTxUrl, registry, type GraveJson } from "@/core/near";
import { checkLiveQuote, recipientProblem, type CashoutIntent, type OneClickQuoteResponse } from "@/core/oneclick";
import { post } from "@/lib/api";
import { tokenAmount } from "@/lib/format";
import { canonicalPayout, defaultRecipient, encodeSolanaSignature, prepareRaise, signerKind } from "@/lib/ownerAction";
import { useWallets } from "@/lib/wallets";

interface Raised {
  txs: string[];
  nearTx?: string;
  recipient?: string;
}

/** An Intents swap a raise started, kept in this browser so a reload keeps tracking it. */
const trackKey = (id: number) => `necropolis:raise-intents:${CONTRACT_ID}:${id}`;

function storedTrack(id: number): Sent | null {
  try {
    return JSON.parse(localStorage.getItem(trackKey(id)) ?? "null") as Sent | null;
  } catch {
    return null;
  }
}

/**
 * A risen grave. Anyone can raise it, and the payout then goes to the owner.
 * The owner can also send this one raise somewhere else, with a signature the
 * contract checks: straight into a NEAR Intents swap, or any address.
 */
export function Raise({ g, symbol, mine, onDone }: { g: GraveJson; symbol: string; mine: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Raised | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Rendered only after the grave loads in the browser, so localStorage is there and can't mismatch server HTML.
  const [track, setTrack] = useState<Sent | null>(() => storedTrack(g.id));
  const chain = g.chain as ChainId;
  const ch = CHAINS[chain];
  const nearCoin = ch.family === "near";
  const toOwner = BigInt(g.amount) - BigInt(g.tithe);
  const paidTo = defaultRecipient(chain, g.owner_id, g.payout_to);
  const payout = useQuery({ queryKey: ["raise-payout", g.id, g.raised], queryFn: () => registry.payout(`raise:${g.id}`), enabled: g.raised });

  const raise = async () => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await post<Raised>("/api/raise", { graveId: g.id }));
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel className="border-ember/40 p-6">
      <h2 className="font-display text-3xl ember-text">Risen.</h2>
      <p className="mt-2 text-bone-2">
        This plot met every condition of the rite.{" "}
        {nearCoin ? (
          <>
            Raising the grave has the contract send the coin it holds: <span className="text-bone">{tokenAmount(toOwner, g.decimals)}</span> to the owner by{" "}
            <Mono>ft_transfer</Mono>, while <span className="text-bone">{tokenAmount(g.tithe, g.decimals)}</span> stays in the ossuary.
          </>
        ) : (
          <>
            Raising the grave asks NEAR&rsquo;s MPC network to sign the payout from the grave address:{" "}
            <span className="text-bone">{tokenAmount(toOwner, g.decimals)}</span> to the owner, <span className="text-bone">{tokenAmount(g.tithe, g.decimals)}</span> to the
            ossuary.
          </>
        )}
      </p>
      {res ? (
        <div className="mt-4 space-y-1 text-sm">
          {res.recipient && (
            <p className="text-bone-3">
              Paid to <Mono>{shortAddress(res.recipient, 8, 8)}</Mono>
            </p>
          )}
          {res.txs.map((t) => (
            <a key={t} className="block font-mono text-ember hover:underline" href={t === "already-broadcast" ? "#" : ch.explorer.tx(t)} target="_blank" rel="noreferrer">
              {t === "already-broadcast" ? "Already broadcast" : `${shortAddress(t, 10, 8)} ↗`}
            </a>
          ))}
          {res.nearTx && !nearCoin && (
            <a className="block text-xs text-bone-3 hover:text-ember" href={nearTxUrl(res.nearTx)} target="_blank" rel="noreferrer">
              NEAR transaction {shortAddress(res.nearTx, 6, 4)} ↗
            </a>
          )}
        </div>
      ) : g.raised && nearCoin ? (
        <p className="mt-4 text-sm text-alive">
          Raised. The coin left the contract{payout.data?.recipient ? <> for <Mono>{shortAddress(payout.data.recipient, 8, 8)}</Mono></> : null}.
        </p>
      ) : (
        <>
          {g.raised && payout.data?.recipient && (
            <p className="mt-4 text-sm text-bone-3">
              Raised. The payout is signed to <Mono>{shortAddress(payout.data.recipient, 8, 8)}</Mono>; sending it again changes nothing if it already landed.
            </p>
          )}
          <Button className="mt-5" disabled={busy} onClick={raise}>
            {busy ? (nearCoin ? "Sending…" : "MPC network signing…") : g.raised ? "Re-broadcast payout" : "Raise this grave"}
          </Button>
        </>
      )}
      {err && <p className="mt-3 text-sm text-danger">{err}</p>}
      {!g.raised && !res && (
        <p className="mt-3 text-xs text-bone-4">
          Anyone can raise a risen grave. Unless the owner signs for another address, the payout goes to{" "}
          {paidTo ? <Mono>{shortAddress(paidTo, 6, 6)}</Mono> : "the payout address the owner sets on this chain"}.
        </p>
      )}
      {track && (
        <section className="mt-6 border-t border-line pt-5" aria-label="NEAR Intents swap">
          <h3 className="text-base font-semibold text-bone">Swapping with NEAR Intents</h3>
          <Tracking
            sent={track}
            from="Raised from the grave"
            refundTo="the owner's payout address"
            onDone={() => {
              localStorage.removeItem(trackKey(g.id));
              setTrack(null);
            }}
          />
        </section>
      )}
      {mine && !g.raised && !res && (
        <Elsewhere
          g={g}
          symbol={symbol}
          toOwner={toOwner}
          paidTo={paidTo}
          onRaised={(r, sent) => {
            setRes(r);
            if (sent) {
              localStorage.setItem(trackKey(g.id), JSON.stringify(sent));
              setTrack(sent);
            }
            onDone();
          }}
        />
      )}
    </Panel>
  );
}

type Mode = "intents" | "address";
type Step =
  | { k: "form" }
  | { k: "preparing" }
  | { k: "review"; recipient: string; message: string; nonce: number; quote?: OneClickQuoteResponse; intent?: CashoutIntent }
  | { k: "signing" | "raising" }
  | { k: "error"; message: string };

/** Above this, the review warns that fees eat the swap. */
const HIGH_COST_PCT = 5;

/** The owner names a one-time destination for this raise, and signs it. */
function Elsewhere({
  g,
  symbol,
  toOwner,
  paidTo,
  onRaised,
}: {
  g: GraveJson;
  symbol: string;
  toOwner: bigint;
  paidTo: string | null;
  onRaised: (r: Raised, sent?: Sent) => void;
}) {
  const w = useWallets();
  const { mutateAsync: signEvm } = useSignMessage();
  const chain = g.chain as ChainId;
  const ch = CHAINS[chain];
  const kind = signerKind(g.owner_id);
  // NEAR Intents lists mainnet Solana and Base coins; testnet coins never.
  const intentsChain = chain === "sol" || chain === "base";
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>(intentsChain ? "intents" : "address");
  const [step, setStep] = useState<Step>({ k: "form" });
  const [addr, setAddr] = useState("");
  const [to, setTo] = useState<CashoutDestinationId>(chain === "base" ? "usdc-base" : "usdc-sol");
  const [typed, setTyped] = useState<Partial<Record<CashoutDestinationId, string>>>({});
  const defaults: Record<CashoutDestinationId, string> = {
    "usdc-sol": (chain === "sol" ? paidTo : w.sol) ?? "",
    "usdc-base": (chain === "base" ? paidTo : w.evm) ?? "",
    "usdc-arb": w.evm ?? "",
    "usdc-near": w.near ?? "",
  };
  const usdcTo = (typed[to] ?? defaults[to]).trim();
  const problem = recipientProblem(to, usdcTo);
  const busy = step.k === "preparing" || step.k === "signing" || step.k === "raising";

  const review = async () => {
    setStep({ k: "preparing" });
    try {
      let recipient: string;
      let quote: OneClickQuoteResponse | undefined;
      let intent: CashoutIntent | undefined;
      if (mode === "intents") {
        if (!paidTo) throw new Error(`Set a payout address on ${ch.name} first, in the Keeper's ledger: NEAR Intents refunds there if the swap can't fill.`);
        quote = await post<OneClickQuoteResponse>("/api/intents/live-quote", {
          chain,
          token: g.token,
          amount: toOwner.toString(),
          to,
          recipient: usdcTo,
          refundTo: paidTo,
        });
        intent = { originAsset: quote.quoteRequest.originAsset, to, amount: toOwner.toString(), recipient: usdcTo, refundTo: paidTo };
        recipient = canonicalPayout(chain, quote.quote.depositAddress ?? "");
      } else {
        recipient = canonicalPayout(chain, addr);
        if (recipient === paidTo) throw new Error("That's where the payout goes anyway: just raise it.");
      }
      if (kind === "near") {
        // A named NEAR owner calls the contract itself: the contract checks the caller, no message to sign.
        const message = `${CONTRACT_ID}.raise_grave({ grave_id: ${g.id}, recipient: ${JSON.stringify(recipient)} })\nfrom ${g.owner_id}`;
        setStep({ k: "review", recipient, message, nonce: 0, quote, intent });
      } else {
        const { nonce, message } = await prepareRaise(g.owner_id, g.id, recipient);
        setStep({ k: "review", recipient, message, nonce, quote, intent });
      }
    } catch (e) {
      setStep({ k: "error", message: (e as Error).message });
    }
  };

  const sign = async (s: Extract<Step, { k: "review" }>) => {
    if (s.quote && s.intent && !checkLiveQuote(s.quote, s.intent).every((c) => c.ok)) {
      setStep({ k: "error", message: "The quote lapsed while you read it. Get a new one." });
      return;
    }
    const intents = !!s.quote;
    setStep({ k: "signing" });
    try {
      let r: Raised;
      if (kind === "near") {
        if (w.near !== g.owner_id) throw new Error(`Connect ${g.owner_id} with a NEAR wallet first.`);
        if (ch.family === "near") {
          const nearTx = await w.nearWallet.call("raise_grave", { grave_id: g.id, recipient: s.recipient }, { tgas: 150 });
          r = { txs: nearTx ? [nearTx] : [], nearTx, recipient: s.recipient };
        } else {
          // The payout's fee payer (Solana) or gas (Base) come from the Sexton; the owner's call fixes the recipient.
          const a = await post<{ solana: unknown; evm: unknown }>("/api/raise", { graveId: g.id, step: "args" });
          const nearTx = await w.nearWallet.call("raise_grave", { grave_id: g.id, solana: a.solana, evm: a.evm, recipient: s.recipient }, { tgas: 300 });
          setStep({ k: "raising" });
          const b = await post<{ txs: string[] }>("/api/raise", { graveId: g.id, step: "broadcast", intents });
          r = { txs: b.txs, nearTx, recipient: s.recipient };
        }
      } else {
        let signature: string;
        if (kind === "solana") {
          const sm = w.solWallet.signMessage;
          if (!sm) throw new Error("This Solana wallet can't sign messages.");
          signature = encodeSolanaSignature(await sm(new TextEncoder().encode(s.message)));
        } else {
          signature = await signEvm({ message: s.message });
        }
        setStep({ k: "raising" });
        r = await post<Raised>("/api/raise", { graveId: g.id, recipient: s.recipient, nonce: s.nonce, signature, intents });
      }
      const sent: Sent | undefined =
        s.quote && s.intent && (chain === "sol" || chain === "base") && r.txs[0]
          ? {
              chain,
              token: g.token,
              symbol,
              to: s.intent.to,
              depositAddress: s.recipient,
              tx: r.txs[0],
              sendFormatted: s.quote.quote.amountInFormatted,
              receiveFormatted: s.quote.quote.amountOutFormatted,
              sentAt: Date.now(),
            }
          : undefined;
      onRaised(r, sent);
    } catch (e) {
      const m = (e as Error).message ?? "";
      setStep({ k: "error", message: /reject|denied|cancel/i.test(m) ? "You declined. Nothing was raised." : m.split("\n")[0] });
    }
  };

  const tab = (m: Mode, label: string) => (
    <button
      key={m}
      type="button"
      role="radio"
      aria-checked={mode === m}
      disabled={busy}
      onClick={() => {
        setMode(m);
        setStep({ k: "form" });
      }}
      className={cx("rounded-full border px-3 py-1.5 text-sm", mode === m ? "border-bone-3 bg-loam-3 text-bone" : "border-line text-bone-3 hover:text-bone")}
    >
      {label}
    </button>
  );

  return (
    <section className="mt-6 border-t border-line pt-5" aria-label="Raise to another address">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left">
        <span className="text-base font-semibold text-bone">Send it somewhere else, this once</span>
        <span className="text-xs text-bone-4">{kind === "near" ? "From your NEAR account" : `Signed by your ${kind === "solana" ? "Solana" : "EVM"} wallet · no fee`}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-4">
          <p className="text-sm text-bone-3">
            You own this grave, so you can name a different destination for this raise only: straight into a NEAR Intents swap, or another address. The contract
            checks your {kind === "near" ? "account" : "signature"} before it pays anyone but you, so nobody else can redirect it, not even the relayer.
          </p>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Where the raise goes">
            {tab("intents", "Swap to USDC with NEAR Intents")}
            {tab("address", "Another address")}
          </div>

          {step.k === "review" ? (
            <ReviewRaise s={step} symbol={symbol} chainName={ch.name} kind={kind} onSign={() => sign(step)} onBack={() => setStep({ k: "form" })} />
          ) : mode === "intents" && !intentsChain ? (
            <p className="text-sm text-bone-3">
              NEAR Intents runs on mainnet and doesn&rsquo;t list testnet coins, so this {ch.name} grave can&rsquo;t swap. On mainnet the raise pays the
              swap&rsquo;s deposit address directly: the same signed, one-time recipient as &ldquo;Another address&rdquo;, which works here.
            </p>
          ) : mode === "intents" ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Receive USDC on">
                <span className="w-12 text-xs text-bone-4">Get</span>
                {CASHOUT_DESTINATIONS.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    role="radio"
                    aria-checked={to === d.id}
                    disabled={busy}
                    onClick={() => setTo(d.id)}
                    className={cx("rounded-full border px-3 py-1.5 text-sm", to === d.id ? "border-bone-3 bg-loam-3 text-bone" : "border-line text-bone-3 hover:text-bone")}
                  >
                    USDC on {d.chain}
                  </button>
                ))}
              </div>
              <label className="block">
                <span className="text-xs text-bone-4">
                  {cashoutDestination(to).chain === "NEAR" ? "NEAR account" : `${cashoutDestination(to).chain} address`} that receives the USDC
                </span>
                <input
                  value={typed[to] ?? defaults[to]}
                  onChange={(e) => setTyped((t) => ({ ...t, [to]: e.target.value }))}
                  spellCheck={false}
                  autoComplete="off"
                  className="mt-1 h-11 w-full rounded-[10px] border border-line bg-loam-2 px-3 font-mono text-sm text-bone outline-none focus:border-bone-3"
                />
                {usdcTo && problem && <span className="mt-1 block text-xs text-danger">{problem}</span>}
              </label>
              <p className="text-xs text-bone-4">
                The whole payout, {tokenAmount(toOwner, g.decimals)} ${symbol}, goes to a deposit address NEAR Intents issues for this one swap. If it can&rsquo;t fill,
                the coin is refunded to {paidTo ? <Mono>{shortAddress(paidTo, 6, 6)}</Mono> : "your payout address"}.
              </p>
              <Button size="sm" disabled={busy || !!problem} onClick={review}>
                {step.k === "preparing" ? "Asking NEAR Intents…" : "Get a live quote"}
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              <input
                aria-label={`Address on ${ch.name} for this raise`}
                value={addr}
                onChange={(e) => setAddr(e.target.value)}
                placeholder={ch.family === "solana" ? "Solana address" : ch.family === "near" ? "NEAR account" : "0x… address"}
                spellCheck={false}
                autoComplete="off"
                className="h-11 w-full rounded-[10px] border border-line-strong bg-loam px-4 font-mono text-sm text-bone placeholder:text-bone-4 focus:border-bone-3 focus:outline-none"
              />
              <p className="text-xs text-bone-4">
                For this raise only. Your payout address stays as it is. Use an address on {ch.name} you control, or a deposit address from an exchange or swap
                you trust.
              </p>
              <Button size="sm" disabled={busy || !addr.trim()} onClick={review}>
                {step.k === "preparing" ? "Preparing…" : "Review"}
              </Button>
            </div>
          )}
          {(step.k === "signing" || step.k === "raising") && (
            <p className="text-sm text-bone-3" aria-live="polite">
              {step.k === "signing" ? (kind === "near" ? "Approve the transaction in your NEAR wallet…" : "Check your wallet…") : ch.family === "near" ? "Sending…" : "MPC network signing the payout…"}
            </p>
          )}
          {step.k === "error" && (
            <p className="text-sm text-danger" role="alert">
              {step.message}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function ReviewRaise({
  s,
  symbol,
  chainName,
  kind,
  onSign,
  onBack,
}: {
  s: Extract<Step, { k: "review" }>;
  symbol: string;
  chainName: string;
  kind: "solana" | "evm" | "near";
  onSign: () => void;
  onBack: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!s.quote) return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [s.quote]);
  const checks = useMemo(() => (s.quote && s.intent ? checkLiveQuote(s.quote, s.intent, now) : []), [s.quote, s.intent, now]);
  const allOk = checks.every((c) => c.ok);
  const q = s.quote;
  const dest = s.intent ? cashoutDestination(s.intent.to) : null;
  const sellUsd = q ? Number(q.quote.amountInUsd) : 0;
  const getUsd = q ? Number(q.quote.amountOutUsd) : 0;
  const cost = sellUsd > 0 ? Math.max(0, ((sellUsd - getUsd) / sellUsd) * 100) : 0;

  return (
    <div className="space-y-4">
      {q && dest && (
        <>
          <dl className="space-y-2 text-sm">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-bone-4">The grave pays</dt>
              <dd className="text-right tabular text-bone">
                {Number(q.quote.amountInFormatted).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${symbol}
                <span className="text-bone-4"> · ${sellUsd.toFixed(2)}</span>
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-bone-4">You get</dt>
              <dd className="text-right">
                <span className="font-display text-xl tabular text-bone">{Number(q.quote.amountOutFormatted).toFixed(2)} USDC</span>
                <span className="block text-xs text-bone-3">
                  on {dest.chain} · at least {(Number(q.quote.minAmountOut) / 10 ** dest.decimals).toFixed(2)}
                </span>
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-bone-4">To</dt>
              <dd className="text-right">
                <Mono>{shortAddress(q.quoteRequest.recipient, 6, 6)}</Mono>
              </dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 border-t border-line pt-2 text-xs text-bone-3">
              <span>Costs {cost.toFixed(2)}% in fees, spread and price impact, including 1Click&rsquo;s 0.25% for apps without a key</span>
              <span>
                Raise within <Countdown until={Date.parse(q.quoteRequest.deadline)} />
              </span>
            </div>
          </dl>
          {cost > HIGH_COST_PCT && (
            <p className="text-sm text-danger" role="alert">
              This swap loses {cost.toFixed(0)}% of its value. NEAR Intents charges fixed fees that swamp small amounts.
            </p>
          )}
          <div className="rounded-[10px] border border-line bg-loam-2 p-3">
            <div className="mb-2 text-xs font-semibold text-bone-2">Checked in this browser</div>
            <Checks checks={checks} />
          </div>
        </>
      )}
      <div>
        <div className="eyebrow">{kind === "near" ? "Your NEAR wallet will send this transaction" : "Your wallet will sign exactly this"}</div>
        <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-all rounded-[10px] border border-line bg-loam px-3 py-2 font-mono text-[11px] leading-relaxed text-bone-2">
          {s.message}
        </pre>
        <p className="mt-1.5 text-xs text-bone-3">
          The contract pays {q ? "the deposit address above" : <Mono>{shortAddress(s.recipient, 6, 6)}</Mono>} on {chainName} only if this {kind === "near" ? "comes from the grave's owner" : "signature is the grave owner's"}
          {kind === "near" ? "" : ", and only once: the nonce is spent"}.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!allOk} onClick={onSign}>
          {kind === "near" ? "Raise from my NEAR account" : "Sign and raise"}
        </Button>
        <Button size="sm" variant="quiet" onClick={onBack}>
          {allOk ? "Back" : "Get a new quote"}
        </Button>
      </div>
    </div>
  );
}
