"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Countdown } from "@/components/autopsy/LiveCashOut";
import { Button, ButtonLink, Mono, Notice, Panel, cx } from "@/components/ui";
import { isNearAccountId, shortAddress } from "@/core/chains";
import { CONTRACT_ID, NETWORK, nearTxUrl, nearView, plotId, registry } from "@/core/near";
import { describeWindow, MAINNET_TERMS, TESTNET_TERMS } from "@/core/resurrection";
import { TEST_BAGS } from "@/core/testnet";
import { post } from "@/lib/api";
import { graveNo, tokenAmount, usd } from "@/lib/format";
import { useWallets } from "@/lib/wallets";
import type { NearBurialStatusJson, NearPrepared } from "@/server/nearBurial";

/** A burial opened in this browser, kept so a reload (or a wallet redirect) picks it up. */
interface Pending {
  prep: NearPrepared;
  epitaph: string;
  /** set once the holder's wallet sent the coin */
  sentAt?: number;
  hash?: string;
}

type Phase =
  | { k: "form" }
  | { k: "appraising" }
  | { k: "appraised"; p: Pending }
  | { k: "sending"; p: Pending }
  | { k: "checking"; p: Pending }
  | { k: "done"; p: Pending; graveId: number }
  | { k: "refused"; p: Pending; reason: string }
  | { k: "error"; message: string };

const TERMS = NETWORK === "mainnet" ? MAINNET_TERMS : TESTNET_TERMS;
const STORE = `necropolis:near-burial:${CONTRACT_ID}`;
const PCTS = [25, 50, 100];
const TEST_COINS = TEST_BAGS.filter((b) => b.chain === "near");
/** Don't start a send that might land after the appraisals lapse. */
const SEND_MARGIN_SECS = 45;

function saved(): Pending | null {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "null") as Pending | null;
  } catch {
    return null;
  }
}

/** Read in event handlers only. */
const nowMs = () => Date.now();

/** Whether a quorum's appraisals will still count when a transfer sent now lands. */
function stillCounts(st: NearBurialStatusJson): boolean {
  return st.appraisals >= st.needed && !!st.valid_until && Number(st.valid_until) - nowMs() / 1000 >= SEND_MARGIN_SECS;
}

/** NEP-297 events from a transaction's logs. */
function eventsOf(logs: string[]): { event: string; data: Record<string, unknown> }[] {
  return logs.flatMap((l) => {
    if (!l.startsWith("EVENT_JSON:")) return [];
    try {
      const e = JSON.parse(l.slice("EVENT_JSON:".length)) as { event: string; data: Record<string, unknown>[] };
      return e.data.map((data) => ({ event: e.event, data }));
    } catch {
      return [];
    }
  });
}

/** Whole and fractional base units, without float rounding. */
function units(raw: bigint, decimals: number, max = 4): string {
  const s = raw.toString().padStart(decimals + 1, "0");
  const whole = BigInt(s.slice(0, s.length - decimals) || "0");
  const frac = decimals ? s.slice(s.length - decimals).slice(0, max).replace(/0+$/, "") : "";
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

export function NearBurial() {
  const params = useSearchParams();
  const router = useRouter();
  const w = useWallets();
  const account = w.near;
  const [phase, setPhase] = useState<Phase>({ k: "form" });
  const [token, setToken] = useState(() => (params.get("token") ?? "").trim().toLowerCase());
  const [pct, setPct] = useState(100);
  const [epitaph, setEpitaph] = useState("");

  // Pick up a burial this browser opened: sent already, or still waiting to be.
  // Read after hydration (localStorage doesn't exist on the server), so in an effect.
  useEffect(() => {
    const s = saved();
    if (!s) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- restoring client-only state once, after hydration
    setPhase(s.sentAt ? { k: "checking", p: s } : { k: "appraised", p: s });
  }, []);

  const validToken = isNearAccountId(token);
  const coin = useQuery({
    queryKey: ["near-coin", token, account],
    enabled: validToken && phase.k === "form",
    retry: 0,
    queryFn: async () => {
      const [meta, balance, plot] = await Promise.all([
        nearView<{ symbol: string; name: string; decimals: number; icon?: string | null }>("ft_metadata", {}, token),
        account ? nearView<string>("ft_balance_of", { account_id: account }, token) : Promise.resolve("0"),
        registry.plot(plotId("near", token)).catch(() => null),
      ]);
      return { meta, balance: BigInt(balance), plot };
    },
  });
  const amount = coin.data ? (coin.data.balance * BigInt(pct)) / 100n : 0n;

  const appraise = async () => {
    if (!account || amount <= 0n) return;
    setPhase({ k: "appraising" });
    try {
      const prep = await post<NearPrepared>("/api/bury/near", { token, sender: account, amount: amount.toString() });
      const p: Pending = { prep, epitaph: epitaph.trim().slice(0, 140) };
      localStorage.setItem(STORE, JSON.stringify(p));
      setPhase({ k: "appraised", p });
    } catch (e) {
      setPhase({ k: "error", message: (e as Error).message });
    }
  };

  const reset = () => {
    localStorage.removeItem(STORE);
    setPhase({ k: "form" });
  };

  const send = async (p: Pending) => {
    setPhase({ k: "sending", p });
    try {
      // The appraisals must still count when the transfer lands.
      const st = await nearView<NearBurialStatusJson>("get_near_burial", { token: p.prep.token, sender: p.prep.sender, nonce: p.prep.nonce, amount: p.prep.amount });
      if (st.registered) {
        const id = await registry.graveIdForPath(p.prep.path);
        if (id !== null && id !== undefined) return finish(p, id);
      }
      if (!stillCounts(st)) {
        throw new Error("The appraisals lapsed before the coin was sent. Nothing moved: ask the coroners again.");
      }
      if (w.near !== p.prep.sender) throw new Error(`Connect ${p.prep.sender} with your NEAR wallet: it's the account the coroners appraised.`);
      const msg = JSON.stringify({ nonce: p.prep.nonce, ...(p.epitaph ? { epitaph: p.epitaph } : {}) });
      const sent: Pending = { ...p, sentAt: nowMs() };
      localStorage.setItem(STORE, JSON.stringify(sent));
      const r = await w.nearWallet.send(p.prep.token, [
        // The contract needs a balance with the token before it can receive it (NEP-145).
        ...(p.prep.storageDeposit
          ? [{ method: "storage_deposit", args: { account_id: CONTRACT_ID, registration_only: true }, deposit: BigInt(p.prep.storageDeposit), tgas: 10 }]
          : []),
        { method: "ft_transfer_call", args: { receiver_id: CONTRACT_ID, amount: p.prep.amount, memo: null, msg }, deposit: 1n, tgas: 150 },
      ]);
      const withHash: Pending = { ...sent, hash: r.hash || undefined };
      localStorage.setItem(STORE, JSON.stringify(withHash));
      const ev = eventsOf(r.logs);
      const minted = ev.find((e) => e.event === "burial");
      if (minted) return finish(withHash, Number(minted.data.grave_id));
      const refused = ev.find((e) => e.event === "burial_refused");
      if (refused) {
        localStorage.removeItem(STORE);
        setPhase({ k: "refused", p: withHash, reason: String(refused.data.reason) });
        return;
      }
      setPhase({ k: "checking", p: withHash });
    } catch (e) {
      const m = (e as Error).message ?? "";
      const s = saved();
      // Declined in the wallet: nothing was sent, the appraisals may still count.
      if (s?.sentAt && /reject|denied|cancel/i.test(m)) localStorage.setItem(STORE, JSON.stringify({ ...s, sentAt: undefined }));
      setPhase({ k: "error", message: /reject|denied|cancel/i.test(m) ? "You declined in your wallet. Nothing was sent." : m.split("\n")[0] });
    }
  };

  const finish = (p: Pending, graveId: number) => {
    localStorage.removeItem(STORE);
    setPhase({ k: "done", p, graveId });
  };

  // After a send whose outcome the wallet didn't report (or a reload), look for the grave.
  useEffect(() => {
    if (phase.k !== "checking") return;
    let alive = true;
    let tries = 0;
    const tick = async () => {
      const id = await registry.graveIdForPath(phase.p.prep.path).catch(() => null);
      if (!alive) return;
      if (id !== null && id !== undefined) return finish(phase.p, id);
      if (++tries > 20) {
        setPhase({ k: "refused", p: phase.p, reason: "No grave appeared. If the coroners' appraisals had lapsed, the token sent the coin back to your wallet." });
        localStorage.removeItem(STORE);
        return;
      }
      timer = setTimeout(tick, 3_000);
    };
    let timer = setTimeout(tick, 500);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.k]);

  return (
    <div className="mx-auto max-w-[1100px] px-4 pb-24 pt-10 sm:px-6 sm:pt-14">
      <p className="eyebrow">Burial · NEAR</p>
      <h1 className="mt-3 font-display text-5xl leading-tight text-bone sm:text-6xl">Bury a NEAR coin.</h1>
      <p className="mt-3 max-w-2xl text-bone-2">
        A dead NEP-141 coin goes straight to the Necropolis contract with one <Mono>ft_transfer_call</Mono> from your NEAR wallet. No grave address, no
        bridge, no MPC read: NEAR itself delivers the coin, and the contract mints your grave in the same call.
      </p>
      <p className="mt-2 text-sm text-bone-3">
        A Solana or Base bag? <Link href="/bury" className="text-ember hover:underline">Bury it from its own wallet →</Link>
      </p>
      {NETWORK === "testnet" && (
        <div className="mt-6">
          <Notice tone="warn">
            Testnet: the coin, the contract and the coroners are real NEAR testnet accounts; the coin&rsquo;s market history is simulated, as for every test bag.
          </Notice>
        </div>
      )}

      <div className="mt-10 grid gap-6 lg:grid-cols-[1fr_360px]">
        <div>
          {phase.k === "form" || phase.k === "appraising" ? (
            !account ? (
              <Panel className="p-8">
                <h2 className="font-display text-3xl text-bone">Connect the NEAR account holding the coin</h2>
                <p className="mt-2 text-bone-2">HOT, Intear or MyNearWallet. The grave is minted to that account, and only it can redirect the payout.</p>
                <Button className="mt-6" onClick={() => w.nearWallet.connect()}>
                  Connect NEAR wallet
                </Button>
              </Panel>
            ) : (
              <Panel className="space-y-5 p-6">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="font-display text-2xl text-bone">Choose the coin</h2>
                  <span className="text-xs text-bone-4">
                    From <Mono>{account}</Mono>
                  </span>
                </div>
                <label className="block">
                  <span className="text-xs text-bone-4">Token contract</span>
                  <input
                    value={token}
                    onChange={(e) => {
                      setToken(e.target.value.trim().toLowerCase());
                      router.replace(`/bury/near${e.target.value.trim() ? `?token=${encodeURIComponent(e.target.value.trim().toLowerCase())}` : ""}`);
                    }}
                    placeholder={NETWORK === "testnet" ? "deadcoin.bagyard.testnet" : "token.near"}
                    spellCheck={false}
                    autoComplete="off"
                    className="mt-1 h-11 w-full rounded-[10px] border border-line-strong bg-loam px-4 font-mono text-sm text-bone placeholder:text-bone-4 focus:border-bone-3 focus:outline-none"
                  />
                </label>
                {NETWORK === "testnet" && TEST_COINS.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-bone-4">
                    Test coins:
                    {TEST_COINS.map((b) => (
                      <button key={b.address} type="button" onClick={() => setToken(b.address)} className="rounded-full border border-line px-2.5 py-1 text-bone-2 hover:text-bone">
                        ${b.symbol}
                      </button>
                    ))}
                  </div>
                )}
                {validToken && coin.isLoading && <p className="text-sm text-bone-3">Reading the coin…</p>}
                {validToken && coin.isError && <p className="text-sm text-danger">That account isn&rsquo;t a NEP-141 coin on NEAR {NETWORK}.</p>}
                {coin.data && (
                  <>
                    <p className="text-sm text-bone-2">
                      You hold{" "}
                      <span className="tabular text-bone">
                        {units(coin.data.balance, coin.data.meta.decimals)} ${coin.data.meta.symbol}
                      </span>{" "}
                      ({coin.data.meta.name}).
                      {coin.data.plot && (
                        <>
                          {" "}
                          Its plot is{" "}
                          <Link className="text-ember hover:underline" href={`/token/near/${token}`}>
                            {coin.data.plot.state.kind.toLowerCase()}
                          </Link>{" "}
                          with {coin.data.plot.grave_count} grave{coin.data.plot.grave_count === 1 ? "" : "s"}.
                        </>
                      )}
                    </p>
                    {coin.data.plot?.state.kind === "RISEN" && (
                      <Notice tone="info">This coin already rose. There&rsquo;s nothing left to wait for: Necropolis won&rsquo;t bury it again.</Notice>
                    )}
                    {coin.data.balance > 0n && coin.data.plot?.state.kind !== "RISEN" && (
                      <>
                        <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="How much to bury">
                          <span className="w-12 text-xs text-bone-4">Bury</span>
                          {PCTS.map((p) => (
                            <button
                              key={p}
                              type="button"
                              role="radio"
                              aria-checked={pct === p}
                              onClick={() => setPct(p)}
                              className={cx("rounded-full border px-3 py-1.5 text-sm", pct === p ? "border-bone-3 bg-loam-3 text-bone" : "border-line text-bone-3 hover:text-bone")}
                            >
                              {p === 100 ? "All" : `${p}%`}
                            </button>
                          ))}
                          <span className="text-xs tabular text-bone-3">
                            {units(amount, coin.data.meta.decimals)} ${coin.data.meta.symbol}
                          </span>
                        </div>
                        <label className="block">
                          <span className="text-xs text-bone-4">Epitaph (optional, on the grave forever)</span>
                          <input
                            value={epitaph}
                            maxLength={140}
                            onChange={(e) => setEpitaph(e.target.value)}
                            placeholder="Here lies my conviction."
                            className="mt-1 h-11 w-full rounded-[10px] border border-line-strong bg-loam px-4 font-display text-lg italic text-bone placeholder:text-bone-4 focus:border-bone-3 focus:outline-none"
                          />
                        </label>
                        <Button disabled={phase.k === "appraising" || amount <= 0n} onClick={appraise}>
                          {phase.k === "appraising" ? "The coroner is appraising…" : "Ask the coroners to appraise it"}
                        </Button>
                        <p className="text-xs text-bone-4">Nothing moves yet. The coroners appraise this exact amount first; then you send it.</p>
                      </>
                    )}
                    {coin.data.balance === 0n && <p className="text-sm text-bone-3">This account holds none of it.</p>}
                  </>
                )}
              </Panel>
            )
          ) : phase.k === "appraised" || phase.k === "sending" ? (
            <Appraised p={phase.p} sending={phase.k === "sending"} onSend={() => send(phase.p)} onCancel={reset} onBuried={(id) => finish(phase.p, id)} />
          ) : phase.k === "checking" ? (
            <Panel className="p-8">
              <h2 className="font-display text-3xl text-bone">Looking for your grave…</h2>
              <p className="mt-2 text-bone-2">The coin was sent. NEAR mints the grave in the same transaction, or the token hands the coin back.</p>
              {phase.p.hash && (
                <a className="mt-3 inline-block font-mono text-sm text-ember hover:underline" href={nearTxUrl(phase.p.hash)} target="_blank" rel="noreferrer">
                  {shortAddress(phase.p.hash, 8, 6)} ↗
                </a>
              )}
            </Panel>
          ) : phase.k === "done" ? (
            <Panel className="border-ember/40 p-8">
              <p className="eyebrow">Buried</p>
              <h2 className="mt-2 font-display text-5xl text-bone">{graveNo(phase.graveId)}</h2>
              <p className="mt-3 text-bone-2">
                {tokenAmount(phase.p.prep.amount, phase.p.prep.decimals)} ${phase.p.prep.symbol} rests in the Necropolis contract. If it ever comes back, 80% comes
                back to <Mono>{phase.p.prep.sender}</Mono>.
              </p>
              <div className="mt-6 flex flex-wrap gap-3">
                <ButtonLink href={`/grave/${phase.graveId}`}>See the grave</ButtonLink>
                {phase.p.hash && (
                  <a className="inline-flex h-11 items-center text-sm text-ember hover:underline" href={nearTxUrl(phase.p.hash)} target="_blank" rel="noreferrer">
                    The transaction ↗
                  </a>
                )}
              </div>
            </Panel>
          ) : phase.k === "refused" ? (
            <Panel className="p-8">
              <h2 className="font-display text-3xl text-bone">The coin came back.</h2>
              <p className="mt-2 text-bone-2">{phase.reason}</p>
              <p className="mt-2 text-sm text-bone-3">
                NEP-141 returns whatever the receiver doesn&rsquo;t keep, so the whole amount is back in <Mono>{phase.p.prep.sender}</Mono>. Nothing was buried.
              </p>
              <Button className="mt-6" onClick={reset}>
                Start over
              </Button>
            </Panel>
          ) : (
            <Panel className="p-8">
              <h2 className="font-display text-3xl text-bone">The burial didn&rsquo;t go through.</h2>
              <p className="mt-3 text-bone-2">{phase.message}</p>
              <div className="mt-6 flex flex-wrap gap-3">
                {saved() && !saved()?.sentAt && (
                  <Button onClick={() => setPhase({ k: "appraised", p: saved()! })}>Back to the appraisal</Button>
                )}
                <Button variant="ghost" onClick={reset}>
                  Start over
                </Button>
              </div>
            </Panel>
          )}
        </div>
        <aside className="space-y-4">
          <Panel className="p-5">
            <div className="eyebrow">What happens</div>
            <ol className="mt-3 space-y-3 text-sm text-bone-2">
              {[
                ["Appraisal", "A quorum of coroners appraises this exact burial: the coin, your account, the amount. It counts for 10 minutes."],
                ["One transfer", "Your wallet sends the coin to the contract with ft_transfer_call."],
                ["Grave minted", "In the same call. Without the quorum, the token hands the coin straight back."],
                ["The rite", `If the coin sustains a real recovery for ${describeWindow(TERMS)}, its plot rises.`],
                ["Raising", "80% returns to you by ft_transfer, or straight into a swap. 20% goes to $BONES holders."],
              ].map(([t, d], i) => (
                <li key={t} className="flex gap-3">
                  <span className="font-display text-bone-4">{i + 1}</span>
                  <span>
                    <span className="text-bone">{t}.</span> {d}
                  </span>
                </li>
              ))}
            </ol>
          </Panel>
          <Panel className="p-5 text-sm text-bone-3">
            <div className="eyebrow">The fine print, in large print</div>
            <ul className="mt-3 space-y-2">
              <li>There is no early exit. The contract holds the coin until its plot rises.</li>
              <li>If the coin never recovers, it stays buried forever.</li>
              <li>Coroners appraise and report; they cannot move buried coins.</li>
            </ul>
          </Panel>
        </aside>
      </div>
    </div>
  );
}

function Appraised({
  p,
  sending,
  onSend,
  onCancel,
  onBuried,
}: {
  p: Pending;
  sending: boolean;
  onSend: () => void;
  onCancel: () => void;
  onBuried: (graveId: number) => void;
}) {
  const { prep } = p;
  const status = useQuery({
    queryKey: ["near-burial", prep.path],
    queryFn: () => nearView<NearBurialStatusJson>("get_near_burial", { token: prep.token, sender: prep.sender, nonce: prep.nonce, amount: prep.amount }),
    refetchInterval: (q) => (q.state.data?.registered ? false : q.state.data && q.state.data.appraisals >= q.state.data.needed ? 15_000 : 4_000),
    initialData: prep.status,
    initialDataUpdatedAt: 0,
  });
  const s = status.data;
  // Buried already (another tab or device, or a wallet redirect that lost the page): go to the grave.
  useEffect(() => {
    if (!s.registered) return;
    let alive = true;
    registry
      .graveIdForPath(prep.path)
      .then((id) => alive && id !== null && id !== undefined && onBuried(id))
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.registered, prep.path]);
  const ready = s.appraisals >= s.needed && !!s.valid_until;
  const until = s.valid_until ? Number(s.valid_until) * 1000 : 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const lapsed = ready && until - now < SEND_MARGIN_SECS * 1000;

  return (
    <Panel className="space-y-5 p-6">
      <div>
        <h2 className="font-display text-3xl text-bone">
          {tokenAmount(prep.amount, prep.decimals)} ${prep.symbol}
        </h2>
        <p className="mt-1 text-sm text-bone-3">
          from <Mono>{prep.sender}</Mono> · {prep.diagnosis.headline}
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {[
          ["Value", usd(prep.appraisal.valueUsd, { precise: true })],
          ["Ossuary weight", usd(prep.appraisal.weightUsd, { precise: true })],
          ["Death score", String(prep.diagnosis.deathScore)],
          ["Plot", prep.opensPlot ? "opens it" : "joins it"],
        ].map(([k, v]) => (
          <div key={k}>
            <dt className="eyebrow">{k}</dt>
            <dd className="mt-1 text-lg font-semibold tabular text-bone">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="rounded-[12px] border border-line bg-loam-2 p-4">
        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="text-bone-2">Coroners appraised this burial</span>
          <span className={cx("tabular", ready ? "text-alive" : "text-bone-2")}>
            {Math.min(s.appraisals, s.needed)} of {s.needed}
          </span>
        </div>
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-loam-3">
          <div className="h-full rounded-full bg-ember transition-[width] duration-700" style={{ width: `${Math.max(4, Math.min(1, s.appraisals / s.needed) * 100)}%` }} />
        </div>
        <p className="mt-2 text-xs text-bone-3">
          {ready ? (
            <>
              The quorum is in. Send within <Countdown until={until - SEND_MARGIN_SECS * 1000} />, while the appraisals still count.
            </>
          ) : (
            "The Sexton appraised first. Each other coroner runs its own process, reads the coin and your balance for itself, and adds its appraisal here."
          )}
        </p>
      </div>
      {p.epitaph && <p className="font-display text-xl italic text-bone-2">&ldquo;{p.epitaph}&rdquo;</p>}
      <div className="flex flex-wrap gap-3">
        <Button disabled={!ready || lapsed || sending} onClick={onSend}>
          {sending ? "Approve in your NEAR wallet…" : `Send ${tokenAmount(prep.amount, prep.decimals)} $${prep.symbol} to the grave`}
        </Button>
        <Button variant="ghost" disabled={sending} onClick={onCancel}>
          {lapsed ? "Ask again" : "Cancel"}
        </Button>
      </div>
      <p className="text-xs text-bone-4">
        Your wallet sends one transaction to <Mono>{prep.token}</Mono>:{" "}
        {prep.storageDeposit ? "a storage deposit so the contract can hold this coin, then " : ""}
        <Mono>ft_transfer_call</Mono> of the exact amount to <Mono>{CONTRACT_ID}</Mono> with nonce {prep.nonce}. Cancelling before you send costs nothing.
      </p>
      {lapsed && <p className="text-sm text-danger">The appraisals lapsed. Nothing moved; ask the coroners again.</p>}
    </Panel>
  );
}
