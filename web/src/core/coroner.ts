/**
 * What an extra coroner has to do, decided from the v2 contract's own state.
 * Pure: no RPC. The runner (`server/coroner.ts`) reads the state and acts.
 *
 * The contract keeps reports that wait for the quorum in storage keys of its
 * own (`appraisal_key`, `report_key` in `contract/src/lib.rs`). Their keys say
 * which burials and plots are waiting, and which coroners have reported. A
 * coroner reads nothing else of another coroner's report: it makes its own.
 */
import type { ContractChain, QuorumJson } from "./near";

const CHAINS: readonly ContractChain[] = ["sol", "base", "sol-devnet", "base-sepolia", "near"];

/** How long a NEAR-coin appraisal counts (`near::NEAR_APPRAISAL_SECS`): the holder sends after the coroners appraise. */
export const NEAR_APPRAISAL_SECS = 600;

/**
 * The coroners a runner signs for, from its config: every `--account <id>`
 * (repeatable, comma lists allowed), else `CORONER_NEAR_ACCOUNTS` (a comma
 * list), else `CORONER_NEAR_ACCOUNT`. Order kept, duplicates dropped.
 */
export function coronerAccounts(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): string[] {
  const flags = argv.flatMap((a, i) => {
    if (a === "--account") return argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? [argv[i + 1]] : [];
    return a.startsWith("--account=") ? [a.slice("--account=".length)] : [];
  });
  const raw = flags.length > 0 ? flags : [env.CORONER_NEAR_ACCOUNTS || env.CORONER_NEAR_ACCOUNT || ""];
  return [...new Set(raw.flatMap((s) => s.split(/[\s,]+/)).filter(Boolean))];
}

/** Don't file a report next to one that is about to expire, or that would expire before it counts. */
export const FRESHNESS_MARGIN_SECS = 60;

export interface GraveParts {
  chain: ContractChain;
  token: string;
  owner: string;
  nonce: number;
  /** NEAR coins only: the exact amount the appraisal binds, in base units */
  amount?: string;
}

/**
 * A grave path: `bag/v1/{chain}/{token}/{owner}/{nonce}` (the contract's
 * `grave_path`), or for a NEAR coin `bag/v1/near/{token}/{sender}/{nonce}/{amount}`
 * (`near::near_grave_path`), which names the amount so an appraisal of one
 * amount can't be spent on a smaller deposit.
 */
export function parseGravePath(path: string): GraveParts | null {
  const m = path.match(/^bag\/v1\/([a-z-]+)\/([^/#]+)\/([^/#]+)\/(0|[1-9]\d{0,9})(?:\/([1-9]\d{0,38}))?$/);
  if (!m || !CHAINS.includes(m[1] as ContractChain)) return null;
  const nonce = Number(m[4]);
  if (nonce > 0xffff_ffff) return null;
  const near = m[1] === "near";
  if (near !== (m[5] !== undefined)) return null;
  return { chain: m[1] as ContractChain, token: m[2], owner: m[3], nonce, ...(near ? { amount: m[5] } : {}) };
}

/** How long an appraisal of this grave path counts (`appraisal_window` in the contract). */
export function appraisalWindowSecs(path: string, q: QuorumJson): number {
  return path.startsWith("bag/v1/near/") ? NEAR_APPRAISAL_SECS : q.max_report_age_secs;
}

/** `apr:{path}#{coroner}`: a coroner's appraisal of a burial, waiting for the quorum. */
export function parseAppraisalKey(key: string): { path: string; coroner: string } | null {
  if (!key.startsWith("apr:")) return null;
  const i = key.lastIndexOf("#");
  if (i <= 4 || i === key.length - 1) return null;
  return { path: key.slice(4, i), coroner: key.slice(i + 1) };
}

/** `vit:rep:{plot}/{coroner}`: a coroner's vital signs for a plot, waiting for the quorum. */
export function parseReportKey(key: string): { plotId: string; coroner: string } | null {
  if (!key.startsWith("vit:rep:")) return null;
  const rest = key.slice("vit:rep:".length);
  const i = rest.lastIndexOf("/");
  if (i <= 0 || i === rest.length - 1) return null;
  return { plotId: rest.slice(0, i), coroner: rest.slice(i + 1) };
}

/** The things other coroners have reported and `me` hasn't: burials by path, plots by id. */
export function waitingOn<T extends { coroner: string }>(entries: (T | null)[], key: (e: T) => string, me: string): string[] {
  const byTarget = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!e) continue;
    const k = key(e);
    byTarget.set(k, (byTarget.get(k) ?? new Set()).add(e.coroner));
  }
  return [...byTarget].filter(([, who]) => [...who].some((c) => c !== me)).map(([k]) => k);
}

export interface WaitingAppraisal {
  coroner: string;
  /** when the contract recorded it, in seconds */
  at: number;
}

/**
 * Whether `me` should appraise a burial now: another coroner's appraisal of it
 * is waiting and still fresh, and `me` hasn't a fresh one waiting already.
 * The next `bury` of the burial counts every appraisal younger than
 * `max_report_age_secs` (`NEAR_APPRAISAL_SECS` for a NEAR coin: pass
 * `appraisalWindowSecs(path, q)` as `windowSecs`).
 */
export function shouldAppraise(waiting: WaitingAppraisal[], me: string, q: QuorumJson, now: number, windowSecs = q.max_report_age_secs): boolean {
  const fresh = (w: WaitingAppraisal) => now - w.at <= windowSecs - FRESHNESS_MARGIN_SECS;
  const mine = waiting.find((w) => w.coroner === me);
  if (mine && fresh(mine)) return false;
  return waiting.some((w) => w.coroner !== me && fresh(w));
}

export interface WaitingReport {
  coroner: string;
  /** the moment the report describes, in seconds */
  t: number;
}

/**
 * Whether a waiting report is a late answer to the round the plot's last
 * observation already agreed. A coroner answers a report only while it is
 * younger than `max_report_age_secs - FRESHNESS_MARGIN_SECS` (`shouldReport`),
 * and the agreed moment, the lower median of the counted times, is no earlier
 * than the report that opened the round. So an answer that lands after the
 * quorum is at most that long after the agreed moment. The contract still
 * keeps it, and counts it toward the next quorum if it is later than the
 * agreed moment, but it is not a new moment to report on.
 */
export function isLateAnswer(t: number, lastObservedT: number | undefined, q: QuorumJson): boolean {
  return lastObservedT !== undefined && t - lastObservedT <= q.max_report_age_secs - FRESHNESS_MARGIN_SECS;
}

/**
 * Whether `me` should report a plot's vital signs now: another coroner's
 * report of a new moment is waiting, a report of ours taken now would
 * describe the same moment (the contract counts reports within
 * `max_report_age_secs` of each other), and no report of ours that already
 * counts with it is waiting. `lastObservedT` is the plot's last observation
 * time: reports that answered that round late (`isLateAnswer`) are ignored,
 * so they don't open a round of their own.
 */
export function shouldReport(waiting: WaitingReport[], me: string, q: QuorumJson, now: number, lastObservedT?: number): boolean {
  const window = q.max_report_age_secs;
  const current = waiting.filter((w) => !isLateAnswer(w.t, lastObservedT, q));
  const others = current.filter((w) => w.coroner !== me && Math.abs(now - w.t) <= window - FRESHNESS_MARGIN_SECS);
  if (others.length === 0) return false;
  const mine = current.find((w) => w.coroner === me);
  if (mine && others.some((o) => Math.abs(mine.t - o.t) <= window)) return false;
  // the contract only accepts a coroner's reports in time order, late answers included
  const stored = waiting.find((w) => w.coroner === me);
  return !stored || now > stored.t;
}
