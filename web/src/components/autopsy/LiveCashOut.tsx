"use client";

import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { encodeFunctionData, erc20Abi } from "viem";
import { useSendTransaction, useSwitchChain } from "wagmi";
import { Button, cx, Mono } from "@/components/ui";
import { CHAINS, shortAddress } from "@/core/chains";
import { CASHOUT_DESTINATIONS, cashoutDestination, type CashoutDestinationId } from "@/core/intents";
import {
  checkLiveQuote,
  isFinalStatus,
  recipientProblem,
  type CashoutIntent,
  type OneClickQuoteResponse,
  type QuoteCheck,
  type SwapProgress,
} from "@/core/oneclick";
import { post } from "@/lib/api";
import { BurnerWalletName } from "@/lib/burner";
import { useConnectSheet, useWallets } from "@/lib/wallets";

type Origin = "sol" | "base";

interface Holding {
  decimals: number;
  balance: string;
  solana?: { tokenProgram: string; source: string; blockhash: string; lastValidBlockHeight: number };
}

/** A sent cash-out, kept in this browser so a reload keeps tracking it. */
export interface Sent {
  chain: Origin;
  token: string;
  symbol: string;
  to: CashoutDestinationId;
  depositAddress: string;
  tx: string;
  sendFormatted: string;
  receiveFormatted: string;
  sentAt: number;
}

type Phase =
  | { k: "form" }
  | { k: "quoting" }
  | { k: "review"; quote: OneClickQuoteResponse; intent: CashoutIntent }
  | { k: "signing"; quote: OneClickQuoteResponse; intent: CashoutIntent }
  | { k: "sent"; sent: Sent }
  | { k: "error"; message: string };

const STORE = "necropolis:cashout";
const PCTS = [25, 50, 100];
/** Above this, the review warns that fees eat the swap. */
const HIGH_COST_PCT = 5;
const BASE_CHAIN_ID = CHAINS.base.evmChainId!;

function stored(chain: Origin, token: string): Sent | null {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? "null") as Sent | null;
    return s && s.chain === chain && s.token === token ? s : null;
  } catch {
    return null;
  }
}

/** Base units to a readable amount, without float rounding on large balances. */
function units(raw: bigint, decimals: number, max = 4): string {
  const s = raw.toString().padStart(decimals + 1, "0");
  const whole = BigInt(s.slice(0, s.length - decimals) || "0");
  const frac = decimals ? s.slice(s.length - decimals).slice(0, max).replace(/0+$/, "") : "";
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

export function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((until - now) / 1000));
  return (
    <span className="tabular">
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}
    </span>
  );
}

export function Checks({ checks }: { checks: QuoteCheck[] }) {
  return (
    <ul className="space-y-1 text-xs">
      {checks.map((c) => (
        <li key={c.label} className={cx("flex gap-2", c.ok ? "text-bone-3" : "text-danger")}>
          <span aria-hidden>{c.ok ? "✓" : "✗"}</span>
          <span>
            <span className="sr-only">{c.ok ? "Passed: " : "Failed: "}</span>
            {c.label}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Cash out for real: a live NEAR Intents quote, checked in this browser, then
 * one transfer from the user's own wallet to the quote's deposit address.
 * Mainnet only. Necropolis never holds the coin and never signs.
 */
export function LiveCashOut({ chain, token, symbol, defaultTo }: { chain: Origin; token: string; symbol: string; defaultTo: CashoutDestinationId }) {
  const w = useWallets();
  const connect = useConnectSheet();
  const { mutateAsync: sendEvm } = useSendTransaction();
  const { mutateAsync: switchChain } = useSwitchChain();
  // A cash-out sent from this browser picks up where it left off. This panel only mounts in the browser,
  // after the dry-run quote loads, so reading localStorage here can't mismatch the server's HTML.
  const [phase, setPhase] = useState<Phase>(() => {
    const s = stored(chain, token);
    return s ? { k: "sent", sent: s } : { k: "form" };
  });
  const [pct, setPct] = useState(100);
  const [to, setTo] = useState<CashoutDestinationId>(defaultTo);
  const [typed, setTyped] = useState<Partial<Record<CashoutDestinationId, string>>>({});

  const burner = w.solWallet.wallet?.adapter.name === BurnerWalletName;
  const owner = chain === "sol" ? (burner ? null : w.sol) : w.evm;

  const hold = useQuery({
    queryKey: ["cashout-holding", chain, token, owner],
    queryFn: () => post<Holding>("/api/intents/holding", { chain, token, owner }),
    enabled: !!owner && phase.k === "form",
    staleTime: 15_000,
    retry: 0,
  });

  const balance = hold.data ? BigInt(hold.data.balance) : 0n;
  const amount = (balance * BigInt(pct)) / 100n;
  const defaults: Record<CashoutDestinationId, string> = {
    "usdc-sol": w.sol && !burner ? w.sol : "",
    "usdc-base": w.evm ?? "",
    "usdc-arb": w.evm ?? "",
    "usdc-near": w.near ?? "",
  };
  const recipient = (typed[to] ?? defaults[to]).trim();
  const problem = recipientProblem(to, recipient);
  const dest = cashoutDestination(to);

  const getQuote = async () => {
    if (!owner || amount <= 0n || problem) return;
    setPhase({ k: "quoting" });
    try {
      const quote = await post<OneClickQuoteResponse>("/api/intents/live-quote", {
        chain,
        token,
        amount: amount.toString(),
        to,
        recipient,
        refundTo: owner,
      });
      setPhase({
        k: "review",
        quote,
        intent: { originAsset: quote.quoteRequest.originAsset, to, amount: amount.toString(), recipient, refundTo: owner },
      });
    } catch (e) {
      setPhase({ k: "error", message: (e as Error).message });
    }
  };

  const send = async (quote: OneClickQuoteResponse, intent: CashoutIntent) => {
    // Re-check at the moment of signing: the deadline moves on while the user reads.
    if (!checkLiveQuote(quote, intent).every((c) => c.ok) || !owner) return;
    const depositAddress = quote.quote.depositAddress!;
    const sendAmount = BigInt(quote.quote.amountIn);
    setPhase({ k: "signing", quote, intent });
    try {
      let tx: string;
      if (chain === "sol") {
        const wallet = w.solWallet;
        if (!wallet.signTransaction) throw new Error("This wallet can't sign transactions.");
        const fresh = await post<Holding>("/api/intents/holding", { chain, token, owner });
        if (!fresh.solana) throw new Error("Couldn't read your token account.");
        if (BigInt(fresh.balance) < sendAmount) throw new Error(`Your wallet holds less ${symbol} than this quote sends.`);
        const ownerPk = new PublicKey(owner);
        const mint = new PublicKey(token);
        const program = new PublicKey(fresh.solana.tokenProgram);
        const deposit = new PublicKey(depositAddress);
        const depositAta = getAssociatedTokenAddressSync(mint, deposit, true, program);
        const t = new Transaction({ feePayer: ownerPk, blockhash: fresh.solana.blockhash, lastValidBlockHeight: fresh.solana.lastValidBlockHeight }).add(
          ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }),
          createAssociatedTokenAccountIdempotentInstruction(ownerPk, depositAta, deposit, mint, program),
          createTransferCheckedInstruction(new PublicKey(fresh.solana.source), mint, depositAta, ownerPk, sendAmount, fresh.decimals, [], program),
        );
        const signed = await wallet.signTransaction(t);
        const r = await post<{ signature: string }>("/api/intents/broadcast", {
          tx: signed.serialize().toString("base64"),
          depositAddress,
          lastValidBlockHeight: fresh.solana.lastValidBlockHeight,
        });
        tx = r.signature;
      } else {
        if (w.evmChainId !== BASE_CHAIN_ID) await switchChain({ chainId: BASE_CHAIN_ID });
        const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [depositAddress as `0x${string}`, sendAmount] });
        tx = await sendEvm({ to: token as `0x${string}`, data, chainId: BASE_CHAIN_ID });
        await post("/api/intents/submit", { depositAddress, txHash: tx });
      }
      const sent: Sent = {
        chain,
        token,
        symbol,
        to: intent.to,
        depositAddress,
        tx,
        sendFormatted: quote.quote.amountInFormatted,
        receiveFormatted: quote.quote.amountOutFormatted,
        sentAt: Date.now(),
      };
      localStorage.setItem(STORE, JSON.stringify(sent));
      setPhase({ k: "sent", sent });
    } catch (e) {
      const m = (e as Error).message ?? "";
      setPhase({ k: "error", message: /reject|denied|cancel/i.test(m) ? "You declined in your wallet. Nothing was sent." : m.split("\n")[0] });
    }
  };

  return (
    <section className="mt-6 border-t border-line pt-5" aria-label="Cash out from your wallet">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-base font-semibold text-bone">Cash out from your wallet</h3>
        <span className="text-xs text-danger">Real money · mainnet</span>
      </div>

      {phase.k === "sent" ? (
        <Tracking
          sent={phase.sent}
          onDone={() => {
            localStorage.removeItem(STORE);
            setPhase({ k: "form" });
          }}
        />
      ) : !owner ? (
        <div className="mt-2 space-y-3 text-sm text-bone-2">
          <p>
            Hold ${symbol} on {chain === "sol" ? "Solana" : "Base"}? Swap it to USDC from your own wallet. NEAR Intents gives a deposit address
            for this one swap, this page checks 1Click&rsquo;s signature on it, and you send the coin there yourself.
          </p>
          {burner && <p className="text-bone-3">The throwaway wallet is devnet only. Connect Phantom or Solflare on mainnet.</p>}
          <Button size="sm" variant="ghost" onClick={() => connect.open(chain === "sol" ? "solana" : "evm")}>
            Connect a {chain === "sol" ? "Solana" : "Base"} wallet
          </Button>
        </div>
      ) : phase.k === "review" || phase.k === "signing" ? (
        <Review
          phase={phase}
          symbol={symbol}
          chain={chain}
          onSend={send}
          onBack={() => setPhase({ k: "form" })}
        />
      ) : (
        <div className="mt-3 space-y-3">
          <div className="text-sm text-bone-2">
            {hold.isLoading ? (
              "Reading your wallet…"
            ) : hold.isError ? (
              <span className="text-bone-3">{(hold.error as Error).message}</span>
            ) : hold.data ? (
              <>
                Your wallet <Mono>{shortAddress(owner, 4, 4)}</Mono> holds{" "}
                <span className="tabular text-bone">
                  {units(balance, hold.data.decimals)} ${symbol}
                </span>
                {chain === "sol" && " in its largest account"}.
              </>
            ) : null}
          </div>

          {hold.data && balance > 0n && (
            <>
              <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="How much to cash out">
                <span className="w-12 text-xs text-bone-4">Send</span>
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
                  {units(amount, hold.data.decimals)} ${symbol}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Receive USDC on">
                <span className="w-12 text-xs text-bone-4">Get</span>
                {CASHOUT_DESTINATIONS.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    role="radio"
                    aria-checked={to === d.id}
                    onClick={() => setTo(d.id)}
                    className={cx("rounded-full border px-3 py-1.5 text-sm", to === d.id ? "border-bone-3 bg-loam-3 text-bone" : "border-line text-bone-3 hover:text-bone")}
                  >
                    USDC on {d.chain}
                  </button>
                ))}
              </div>
              <label className="block">
                <span className="text-xs text-bone-4">{dest.chain === "NEAR" ? "NEAR account" : `${dest.chain} address`} that receives the USDC</span>
                <input
                  value={typed[to] ?? defaults[to]}
                  onChange={(e) => setTyped((t) => ({ ...t, [to]: e.target.value }))}
                  spellCheck={false}
                  autoComplete="off"
                  className="mt-1 h-11 w-full rounded-[10px] border border-line bg-loam-2 px-3 font-mono text-sm text-bone outline-none focus:border-bone-3"
                  placeholder={dest.chain === "NEAR" ? "you.near" : dest.chain === "Solana" ? "Solana address" : "0x…"}
                />
                {recipient && problem && <span className="mt-1 block text-xs text-danger">{problem}</span>}
              </label>
              <p className="text-xs text-bone-4">If the swap can&rsquo;t fill, NEAR Intents refunds the coin to the wallet you send from.</p>
              <Button size="sm" onClick={getQuote} disabled={amount <= 0n || !!problem}>
                Get a live quote
              </Button>
            </>
          )}
          {hold.data && balance === 0n && <p className="text-sm text-bone-3">Nothing to cash out from this wallet.</p>}
          {phase.k === "quoting" && <p className="text-sm text-bone-3">Asking NEAR Intents for a live quote…</p>}
          {phase.k === "error" && (
            <p className="text-sm text-danger" role="alert">
              {phase.message}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Review({
  phase,
  symbol,
  chain,
  onSend,
  onBack,
}: {
  phase: Extract<Phase, { k: "review" } | { k: "signing" }>;
  symbol: string;
  chain: Origin;
  onSend: (q: OneClickQuoteResponse, i: CashoutIntent) => void;
  onBack: () => void;
}) {
  const { quote: q, intent } = phase;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const checks = useMemo(() => checkLiveQuote(q, intent, now), [q, intent, now]);
  const allOk = checks.length > 0 && checks.every((c) => c.ok);
  const dest = cashoutDestination(intent.to);
  const deadline = Date.parse(q.quoteRequest.deadline);
  const sellUsd = Number(q.quote.amountInUsd);
  const getUsd = Number(q.quote.amountOutUsd);
  const cost = sellUsd > 0 ? Math.max(0, ((sellUsd - getUsd) / sellUsd) * 100) : 0;

  return (
    <div className="mt-3 space-y-4">
      <dl className="space-y-2 text-sm">
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-bone-4">You send</dt>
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
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-bone-4">Deposit address</dt>
          <dd className="text-right">
            <Mono>{shortAddress(q.quote.depositAddress ?? "", 6, 6)}</Mono>
          </dd>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 border-t border-line pt-2 text-xs text-bone-3">
          <span>
            Costs {cost.toFixed(2)}% in fees, spread and price impact, including 1Click&rsquo;s 0.25% for apps without a key
          </span>
          <span>
            Send within <Countdown until={deadline} />
          </span>
        </div>
      </dl>

      {cost > HIGH_COST_PCT && (
        <p className="text-sm text-danger" role="alert">
          This swap loses {cost.toFixed(0)}% of its value. NEAR Intents charges fixed fees that swamp small amounts; a larger amount loses less.
        </p>
      )}

      <div className="rounded-[10px] border border-line bg-loam-2 p-3">
        <div className="mb-2 text-xs font-semibold text-bone-2">Checked in this browser</div>
        <Checks checks={checks} />
      </div>

      <p className="text-xs text-bone-3">
        Your wallet will ask you to sign one transfer of ${symbol} to the deposit address on {chain === "sol" ? "Solana" : "Base"} mainnet. It pays the
        network fee{chain === "sol" ? ", plus about 0.002 SOL if the deposit address has no $" + symbol + " account yet" : ""}. Necropolis takes no cut.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!allOk || phase.k === "signing"} onClick={() => onSend(q, intent)}>
          {phase.k === "signing" ? "Waiting for your wallet…" : `Send ${Number(q.quote.amountInFormatted).toLocaleString("en-US", { maximumFractionDigits: 4 })} $${symbol}`}
        </Button>
        <Button size="sm" variant="quiet" disabled={phase.k === "signing"} onClick={onBack}>
          {allOk ? "Cancel" : "Get a new quote"}
        </Button>
      </div>
    </div>
  );
}

const STEPS: { label: string; reached: (s: SwapProgress["status"]) => boolean }[] = [
  { label: "Sent from your wallet", reached: () => true },
  { label: "NEAR Intents saw the deposit", reached: (s) => s !== "PENDING_DEPOSIT" },
  { label: "Solvers swapping", reached: (s) => s === "PROCESSING" || s === "SUCCESS" },
  { label: "Delivered", reached: (s) => s === "SUCCESS" },
];

/**
 * A swap in flight, polled from 1Click. `from` names the first step: a wallet
 * transfer here, a grave's raise on the grave page. `refundTo` says where a
 * refund lands.
 */
export function Tracking({ sent, onDone, from = STEPS[0].label, refundTo = "your wallet" }: { sent: Sent; onDone: () => void; from?: string; refundTo?: string }) {
  const status = useQuery({
    queryKey: ["cashout-status", sent.depositAddress],
    queryFn: () => post<SwapProgress>("/api/intents/status", { depositAddress: sent.depositAddress }),
    refetchInterval: (q) => (q.state.data && isFinalStatus(q.state.data.status) ? false : 5000),
    retry: 2,
  });
  const s = status.data;
  const dest = cashoutDestination(sent.to);
  const origin = CHAINS[sent.chain];
  const final = s && isFinalStatus(s.status);

  return (
    <div className="mt-3 space-y-3" aria-live="polite">
      <p className="text-sm text-bone-2">
        {sent.sendFormatted} ${sent.symbol} → about {Number(sent.receiveFormatted).toFixed(2)} USDC on {dest.chain}
      </p>
      <ol className="space-y-1.5 text-sm">
        {STEPS.map((step) => {
          const on = s ? step.reached(s.status) : step.label === STEPS[0].label;
          return (
            <li key={step.label} className={cx("flex gap-2", on ? "text-bone" : "text-bone-4")}>
              <span aria-hidden>{on ? "●" : "○"}</span>
              {step.label === STEPS[0].label ? from : step.label}
              {step.label === STEPS[0].label && (
                <a href={origin.explorer.tx(sent.tx)} target="_blank" rel="noreferrer" className="text-ember hover:underline">
                  transaction
                </a>
              )}
              {step.label === "Delivered" && s?.status === "SUCCESS" && s.destinationTxs[0] && (
                <a href={dest.txUrl(s.destinationTxs[0])} target="_blank" rel="noreferrer" className="text-ember hover:underline">
                  {s.amountOutFormatted ?? ""} USDC
                </a>
              )}
            </li>
          );
        })}
      </ol>
      {s?.status === "INCOMPLETE_DEPOSIT" && <p className="text-sm text-bone-3">The deposit came up short of the quote. NEAR Intents refunds it by the deadline.</p>}
      {s?.status === "REFUNDED" && (
        <p className="text-sm text-bone-3">
          The swap couldn&rsquo;t fill, so NEAR Intents refunded {s.refundedAmountFormatted ?? "the coin"} ${sent.symbol} to {refundTo}.
        </p>
      )}
      {s?.status === "FAILED" && <p className="text-sm text-danger">NEAR Intents reports the swap failed. Check the deposit transaction; refunds go to {refundTo}.</p>}
      {status.isError && <p className="text-sm text-bone-3">{(status.error as Error).message}</p>}
      <p className="text-xs text-bone-4">
        Deposit address <Mono>{shortAddress(sent.depositAddress, 6, 6)}</Mono>. Status from NEAR Intents 1Click{s?.updatedAt ? `, ${new Date(s.updatedAt).toLocaleTimeString()}` : ""}.
      </p>
      {final && (
        <Button size="sm" variant="ghost" onClick={onDone}>
          Done
        </Button>
      )}
    </div>
  );
}
