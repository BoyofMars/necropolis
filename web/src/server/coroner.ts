/**
 * An extra coroner for the v2 contract's quorum. Server-only; run it with
 * `scripts/coroner.ts`, one process per coroner account.
 *
 * It watches the contract for reports other coroners left waiting, and files
 * its own, signed with its own key, from its own reads. It never uses another
 * coroner's numbers, only the fact that a burial or a plot is waiting:
 *
 *  - A burial waiting for appraisals: it derives the grave address itself
 *    (offline, then checked with the MPC network), reads the deposit at the
 *    grave from the origin chain (finalized on Solana, `safe` on Base), checks
 *    the token is eligible, appraises it, and calls `appraise`. The next
 *    `bury` of that burial counts it.
 *  - A NEAR-coin burial waiting for appraisals: the coin hasn't moved yet, so
 *    it checks the sender holds the exact amount the path names, appraises it
 *    and calls `appraise_near`. The holder's `ft_transfer_call` counts it.
 *  - A plot waiting for vital signs: it reads the plot from NEAR, picks the
 *    plot's market the way every coroner does (`plotMarket`), reads that
 *    market's accounts from Solana itself and calls `observe_market`, or
 *    `observe` for a plot with a simulated market. If its report completes the
 *    quorum, the rite moves.
 *
 * On testnet the market numbers in a vital-signs report, and a test bag's
 * price history, come from the same simulation the Sexton uses (devnet tokens
 * have no markets). What each coroner reads for itself there is the chain:
 * the deposit, the mint, the market's accounts. A market's liquidity, price
 * and market cap are read by the NEAR MPC network, never taken from a coroner.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { createPublicClient, erc20Abi, http, type Hex } from "viem";
import { base, baseSepolia } from "viem/chains";
import { appraise, eligibility, type AppraisalJson } from "@/core/appraisal";
import { CHAINS, type ChainId } from "@/core/chains";
import {
  appraisalWindowSecs,
  parseAppraisalKey,
  parseGravePath,
  parseReportKey,
  shouldAppraise,
  shouldReport,
  waitingOn,
  type GraveParts,
} from "@/core/coroner";
import { diagnose } from "@/core/death";
import { CONTRACT_ID, NEAR_RPC, NETWORK, nearView, plotId as plotIdOf, registry, type ObservationJson, type QuorumJson } from "@/core/near";
import { seanceObservation } from "@/core/testnet";
import { graveAddress } from "./burial";
import { getDossier } from "./dossier";
import { observeMarket, plotMarket } from "./market";
import { appraiseNearBurial } from "./nearBurial";
import { solanaRpcUrl } from "./providers";
import { parseEvents, type ContractCall } from "./sexton";

export interface CoronerAction {
  kind: "appraise" | "observe" | "observe_market";
  /** a grave path, or a plot id */
  target: string;
  /** what happened, in a few words */
  outcome: string;
  nearTx?: string;
}

/** Storage keys of the contract under `prefix` (NEAR RPC `view_state`). */
async function storageKeys(prefix: string): Promise<string[]> {
  const res = await fetch(NEAR_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "coroner",
      method: "query",
      params: { request_type: "view_state", finality: "optimistic", account_id: CONTRACT_ID, prefix_base64: Buffer.from(prefix).toString("base64") },
    }),
  });
  const body = (await res.json()) as { result?: { values: { key: string }[] }; error?: { data?: string; message?: string } };
  if (!body.result) throw new Error(`view_state ${prefix}: ${body.error?.data ?? body.error?.message ?? `HTTP ${res.status}`}`);
  return body.result.values.map((v) => Buffer.from(v.key, "base64").toString("utf8"));
}

function panicOf(failure: unknown): string {
  const m = JSON.stringify(failure);
  return m.match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? m.slice(0, 200);
}

/** The deposit at a grave address, read from the origin chain at finality. */
async function depositAt(chain: ChainId, token: string, grave: string): Promise<{ raw: bigint; decimals: number } | null> {
  if (CHAINS[chain].family === "solana") {
    const conn = new Connection(solanaRpcUrl(chain as "sol" | "sol-devnet"), "finalized");
    const mint = new PublicKey(token);
    const mintInfo = await conn.getAccountInfo(mint, "finalized");
    if (!mintInfo) return null;
    const program = mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    const ata = getAssociatedTokenAddressSync(mint, new PublicKey(grave), true, program);
    const acc = await conn.getAccountInfo(ata, "finalized");
    return acc ? { raw: acc.data.readBigUInt64LE(64), decimals: mintInfo.data[44] } : null;
  }
  const client =
    chain === "base"
      ? createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL) })
      : createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC_URL) });
  const safe = await client.getBlock({ blockTag: "safe" });
  const read = { address: token as Hex, abi: erc20Abi, blockNumber: safe.number } as const;
  const [decimals, raw] = await Promise.all([
    client.readContract({ ...read, functionName: "decimals" }),
    client.readContract({ ...read, functionName: "balanceOf", args: [grave as Hex] }),
  ]);
  return { raw, decimals };
}

/** This coroner's own appraisal of a burial, or why it won't give one. */
async function appraiseBurial(path: string, g: GraveParts): Promise<{ json: AppraisalJson; summary: string } | { skip: string }> {
  const chain = g.chain as ChainId;
  if (CHAINS[chain].network !== NETWORK) return { skip: `${chain} is not on ${NETWORK}` };
  const grave = await graveAddress(chain, path);
  const deposit = await depositAt(chain, g.token, grave);
  if (!deposit || deposit.raw === 0n) return { skip: `no finalized deposit at the grave ${grave} yet` };
  const [dossier, plot] = await Promise.all([
    getDossier(chain, g.token, { history: true, safety: true }),
    registry.plot(plotIdOf(g.chain, g.token)).catch(() => null),
  ]);
  const d = diagnose(dossier);
  const el = eligibility(d, dossier, plot?.state.kind);
  if (!el.ok) return { skip: `not eligible: ${el.reason}` };
  const ui = Number(deposit.raw) / 10 ** deposit.decimals;
  const ap = appraise(dossier, d, ui, deposit.decimals, !plot);
  return {
    json: ap.json,
    summary: `${ui} ${ap.json.symbol} at ${grave}, value $${ap.valueUsd.toFixed(2)}, weight $${ap.weightUsd.toFixed(2)}, death score ${ap.json.death_score}${plot ? "" : ", opens the plot"}`,
  };
}

export interface CoronerOptions {
  /** this coroner's NEAR account */
  me: string;
  /** signs as `me` */
  call: ContractCall;
  /** decide and log, but send nothing */
  dryRun?: boolean;
  log?: (line: string) => void;
}

/** One pass: appraise the burials and report the plots other coroners are waiting on. */
export async function coronerTick(o: CoronerOptions): Promise<CoronerAction[]> {
  const log = o.log ?? (() => {});
  const [q, appraisalKeys, reportKeys] = await Promise.all([nearView<QuorumJson>("get_quorum"), storageKeys("apr:"), storageKeys("vit:rep:")]);
  const actions: CoronerAction[] = [];

  for (const path of waitingOn(appraisalKeys.map(parseAppraisalKey), (e) => e.path, o.me)) {
    const act = (outcome: string, nearTx?: string) => actions.push({ kind: "appraise", target: path, outcome, nearTx });
    try {
      const waiting = await nearView<{ coroner: string; at: string }[]>("get_appraisals", { path });
      const now = Math.floor(Date.now() / 1000);
      if (!shouldAppraise(waiting.map((w) => ({ coroner: w.coroner, at: Number(w.at) })), o.me, q, now, appraisalWindowSecs(path, q))) continue;
      const g = parseGravePath(path);
      if (!g) {
        act("skipped: not a grave path");
        continue;
      }
      if ((await registry.graveIdForPath(path)) != null) continue;
      if (g.chain === "near") {
        // A NEAR coin is appraised before it moves: the sender must hold it now.
        const near = await appraiseNearBurial(g.token, g.owner, BigInt(g.amount!));
        if (!near.ok) {
          act(`skipped: ${near.reason}`);
          continue;
        }
        log(`appraising ${path}: ${near.summary}`);
        if (o.dryRun) {
          act(`dry run: would appraise (${near.summary})`);
          continue;
        }
        const res = await o.call("appraise_near", { token: g.token, sender: g.owner, nonce: g.nonce, amount: g.amount, appraisal: near.json }, 30);
        if (res.failure) act(`refused: ${panicOf(res.failure)}`, res.hash);
        else act(parseEvents(res.logs).some((e) => e.event === "appraisal_reported") ? "appraisal recorded" : "sent", res.hash);
        continue;
      }
      const mine = await appraiseBurial(path, g);
      if ("skip" in mine) {
        act(`skipped: ${mine.skip}`);
        continue;
      }
      log(`appraising ${path}: ${mine.summary}`);
      if (o.dryRun) {
        act(`dry run: would appraise (${mine.summary})`);
        continue;
      }
      const res = await o.call("appraise", { chain: g.chain, token: g.token, origin_owner: g.owner, nonce: g.nonce, appraisal: mine.json }, 30);
      if (res.failure) act(`refused: ${panicOf(res.failure)}`, res.hash);
      else act(parseEvents(res.logs).some((e) => e.event === "appraisal_reported") ? "appraisal recorded" : "sent", res.hash);
    } catch (e) {
      act(`error: ${(e as Error).message}`, (e as { nearTx?: string }).nearTx || undefined);
    }
  }

  for (const plotId of waitingOn(reportKeys.map(parseReportKey), (e) => e.plotId, o.me)) {
    try {
      const waiting = await nearView<{ coroner: string; observation: ObservationJson }[]>("get_vitals_reports", { plot_id: plotId });
      const plot = await registry.plot(plotId);
      if (!plot || plot.state.kind === "RISEN") continue;
      const now = Math.floor(Date.now() / 1000);
      const lastObservedT = plot.last_observation ? Number(plot.last_observation.t) : undefined;
      if (!shouldReport(waiting.map((w) => ({ coroner: w.coroner, t: Number(w.observation.t) })), o.me, q, now, lastObservedT)) continue;
      if (CHAINS[plot.chain as ChainId].network !== "testnet") {
        actions.push({ kind: "observe", target: plotId, outcome: "skipped: vital signs come from the testnet simulation only" });
        continue;
      }
      const step = plot.state.kind === "STIRRING" ? plot.state.count : 0;
      const observation = seanceObservation(Number(plot.baseline_mcap_usd), step, now);
      const market = await plotMarket(plot);
      const kind = market ? "observe_market" : "observe";
      log(`reporting ${plotId}${market ? ` from its market ${market}` : ""}`);
      if (o.dryRun) {
        actions.push({ kind, target: plotId, outcome: "dry run: would report" });
        continue;
      }
      const res = market
        ? await observeMarket(plotId, plot.chain, plot.token, market, observation, o.call).then((m) => ({ hash: m.nearTx, logs: [], events: m.events, failure: null }))
        : await o.call("observe", { plot_id: plotId, observation }, 50).then((r) => ({ ...r, events: parseEvents(r.logs) }));
      if (res.failure) {
        actions.push({ kind, target: plotId, outcome: `refused: ${panicOf(res.failure)}`, nearTx: res.hash });
        continue;
      }
      const agreed = res.events.find((e) => e.event === "vitals_agreed")?.data;
      const awaiting = res.events.find((e) => e.event === "awaiting_quorum")?.data;
      const transition = res.events.find((e) => e.event === "observation")?.data.transition;
      const verified = res.events.some((e) => e.event === "market_verified");
      const outcome = agreed
        ? `quorum met with ${(agreed.coroners as string[]).join(", ")}${verified ? ", market read by MPC" : ""}${transition ? `, ${String(transition)}` : ""}`
        : awaiting
          ? `waiting (${String(awaiting.reports)} of ${String(awaiting.needed)})`
          : "sent";
      actions.push({ kind, target: plotId, outcome, nearTx: res.hash });
    } catch (e) {
      actions.push({ kind: "observe", target: plotId, outcome: `error: ${(e as Error).message}`, nearTx: (e as { nearTx?: string }).nearTx || undefined });
    }
  }
  return actions;
}
