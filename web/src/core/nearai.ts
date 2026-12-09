/**
 * The second opinion: an AI coroner on NEAR AI Cloud reviews the same evidence
 * as the death model, inside a hardware enclave (Intel TDX with NVIDIA GPUs),
 * and signs its reply there. Everything needed to check that reply ships with
 * it, so anyone can re-run the checks in the browser.
 *
 * This file is shared by the server (which asks) and the browser (which can
 * re-check), so it only uses WebCrypto and viem.
 */
import { recoverMessageAddress, type Hex } from "viem";
import {
  configMatches,
  expectedSignedText,
  hexToBytes,
  isDebugTd,
  parseTdxQuote,
  replayRtmr3,
  reportDataBinds,
  sameBytes,
  type SignatureKind,
  type TdxEvent,
} from "./attest";
import { CHAINS, type ChainId } from "./chains";
import { densify, type Condition, type Diagnosis } from "./death";
import { val, type TokenDossier } from "./vitals";

/** A NEAR-operated "Confidential TEE" model: GLM-5.3 Flash, served on TDX + NVIDIA confidential GPUs. */
export const NEAR_AI_MODEL = "z-ai/glm-5.3-flash";
export const NEAR_AI_DOCS = "https://docs.near.ai/cloud/verification";

const CONDITIONS: Condition[] = ["ALIVE", "FADING", "CRITICAL", "DEAD", "UNKNOWN"];
const CONFIDENCE = ["low", "medium", "high"] as const;
const MAX_WORDS = 70;
const DAY = 86_400;

export interface OpinionVerdict {
  condition: Condition;
  /** Computed by us: the AI's condition equals the death model's. */
  agree: boolean;
  confidence: (typeof CONFIDENCE)[number];
  reasoning: string;
}

/** What the AI coroner sees: the measured facts, rounded, and the death model's verdict. */
export interface OpinionEvidence {
  token: { symbol: string; chain: string; testnet: boolean; simulatedHistory: boolean; ageDays?: number; neverLeftLaunchpad?: boolean };
  now: Record<string, number | undefined>;
  history?: {
    days: number;
    startsAfterLaunch: boolean;
    peak7dAvgDailyVolumeUsd?: number;
    avgDailyVolumeLast30dUsd: number;
    avgDailyVolumeLast7dUsd: number;
    dropFromHighestClosePct?: number;
    daysSinceDayWithOver50UsdVolume?: number;
    dailyVolumeUsdLast30d: number[];
  };
  safetyFlags: string[];
  firstCoroner: { condition: Condition; deathScore?: number; cause: string; notes: string[] };
}

const sig3 = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? undefined : Number(n.toPrecision(3)));
const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

export function opinionEvidence(dossier: TokenDossier, d: Diagnosis, nowSecs = Math.floor(Date.now() / 1000)): OpinionEvidence {
  const p = dossier.profile;
  const v = dossier.vitals;
  const today = Math.floor(nowSecs / DAY) * DAY;
  const hist = densify([...dossier.history].sort((a, b) => a.t - b.t), dossier.history.length ? today : undefined);
  const last30 = hist.slice(-30).map((c) => c.v);
  const last7 = hist.slice(-7).map((c) => c.v);
  return {
    token: {
      symbol: p.symbol,
      chain: CHAINS[p.ref.chain as ChainId]?.name ?? p.ref.chain,
      testnet: CHAINS[p.ref.chain as ChainId]?.network === "testnet",
      simulatedHistory: dossier.historySource === "simulated",
      ageDays: p.createdAt ? Math.max(0, Math.round((nowSecs - p.createdAt / 1000) / DAY)) : undefined,
      neverLeftLaunchpad: p.bondingCurveOnly || undefined,
    },
    now: {
      priceUsd: sig3(val(v.priceUsd)),
      marketCapUsd: sig3(val(v.marketCapUsd)),
      liquidityUsd: sig3(val(v.liquidityUsd)),
      volume24hUsd: sig3(val(v.volume24hUsd)),
      trades24h: val(v.trades24h),
      uniqueTraders24h: val(v.traders24h),
      holders: val(v.holderCount),
    },
    history:
      hist.length >= 2
        ? {
            days: hist.length,
            startsAfterLaunch: d.historyTruncated,
            peak7dAvgDailyVolumeUsd: sig3(d.peakDailyVolumeUsd),
            avgDailyVolumeLast30dUsd: sig3(avg(last30)) ?? 0,
            avgDailyVolumeLast7dUsd: sig3(avg(last7)) ?? 0,
            dropFromHighestClosePct: d.drawdownFromAth !== undefined ? Math.round(d.drawdownFromAth * 1000) / 10 : undefined,
            daysSinceDayWithOver50UsdVolume: d.lastSignOfLife ? Math.round((today - d.lastSignOfLife.t) / DAY) : hist.length,
            dailyVolumeUsdLast30d: last30.map((x) => sig3(x) ?? 0),
          }
        : undefined,
    safetyFlags: (dossier.safety?.flags ?? []).map((f) => f.code),
    firstCoroner: { condition: d.condition, deathScore: d.deathScore, cause: d.cause.title, notes: d.notes },
  };
}

const SYSTEM = `You are the second coroner at Necropolis, a graveyard for dead memecoins. The first coroner is a fixed formula. You get the same measured evidence and its verdict, and you judge independently, from the numbers only: is this token's market still alive?

Conditions:
ALIVE: real, regular trading.
FADING: still trading, but weakly or in decline.
CRITICAL: barely trading; close to no market.
DEAD: no meaningful market left.
UNKNOWN: the evidence is too thin to say.

Rules: use only the evidence given. No price predictions and no advice to buy, sell or hold. If the chain is a testnet or the history is simulated, judge the numbers as given and say so in a few words.

Reply with one JSON object and nothing else:
{"condition": "ALIVE" | "FADING" | "CRITICAL" | "DEAD" | "UNKNOWN", "confidence": "low" | "medium" | "high", "reasoning": "at most 60 words of plain English, naming the numbers that decided it"}`;

export function opinionMessages(e: OpinionEvidence): { role: "system" | "user"; content: string }[] {
  return [
    { role: "system", content: SYSTEM },
    { role: "user", content: `Evidence for $${e.token.symbol}:\n${JSON.stringify(e)}` },
  ];
}

/** Read the AI's JSON verdict. Throws if there isn't one. */
export function parseVerdict(content: string, ours: Condition): OpinionVerdict {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON verdict in the reply");
  const raw = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
  const condition = String(raw.condition ?? "").trim().toUpperCase() as Condition;
  if (!CONDITIONS.includes(condition)) throw new Error(`unknown condition "${String(raw.condition)}"`);
  const conf = String(raw.confidence ?? "").trim().toLowerCase();
  const words = String(raw.reasoning ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  return {
    condition,
    agree: condition === ours,
    confidence: (CONFIDENCE as readonly string[]).includes(conf) ? (conf as OpinionVerdict["confidence"]) : "medium",
    reasoning: words.length > MAX_WORDS ? `${words.slice(0, MAX_WORDS).join(" ")}…` : words.join(" "),
  };
}

/** The enclave evidence for the key that signed: a TDX quote and what it measured. */
export interface AttestedKey {
  /** "model": the GPU enclave running the model. "gateway": NEAR AI's gateway enclave. */
  source: "model" | "gateway";
  signingAddress: string;
  /** Intel TDX quote, hex. */
  quote: string;
  /** The measured configuration (docker compose) whose hash is the quote's MRCONFIGID. */
  appCompose: string;
  /** The IMR 3 runtime events that replay to the quote's RTMR3. */
  eventLog: TdxEvent[];
}

export interface OpinionProof {
  model: string;
  chatId: string;
  /** The exact request body we sent. */
  requestBody: string;
  /** The exact response body NEAR AI returned. */
  responseBody: string;
  signature: { text: string; signature: string; signing_address: string; signing_algo: string; signature_kind: SignatureKind };
  /** Our fresh 32-byte nonce, hex, which the quote must contain. */
  nonce: string;
  attested: AttestedKey;
}

export interface KeyChecks {
  /** The quote's report data is the signing address and our nonce. */
  bindsKeyAndNonce: boolean;
  /** The quote's MRCONFIGID is the hash of the measured configuration. */
  config: boolean;
  /** The runtime event log replays to the quote's RTMR3. */
  runtimeLog: boolean;
  /** The enclave is not in debug mode. */
  notDebug: boolean;
}

export interface ProofChecks extends KeyChecks {
  /** The signed text is sha256(request):sha256(response) of the exact bytes. */
  hashes: boolean;
  /** The EIP-191 signature recovers to the signing address. */
  signature: boolean;
  /** The signing address is the attested key chosen before asking. */
  signer: boolean;
}

export interface OpinionChecks extends ProofChecks {
  /** Intel signed the quote: chain to the pinned Intel SGX Root CA (server only). */
  intel: boolean;
  intelChain?: string[];
  intelReason?: string;
}

export type SecondOpinion =
  | { status: "off" }
  | {
      status: "ok";
      symbol: string;
      askedAt: string;
      ours: { condition: Condition; deathScore?: number };
      verdict: OpinionVerdict;
      checks: OpinionChecks;
      verified: boolean;
      proof: OpinionProof;
    };

export async function checkKey(k: AttestedKey, nonce: string): Promise<KeyChecks> {
  const out: KeyChecks = { bindsKeyAndNonce: false, config: false, runtimeLog: false, notDebug: false };
  let q;
  try {
    q = parseTdxQuote(hexToBytes(k.quote));
  } catch {
    return out;
  }
  try {
    out.bindsKeyAndNonce = reportDataBinds(q.reportData, k.signingAddress, nonce);
  } catch {}
  out.notDebug = !isDebugTd(q.tdAttributes);
  out.config = await configMatches(q.mrConfigId, k.appCompose).catch(() => false);
  out.runtimeLog = await replayRtmr3(k.eventLog).then((r) => sameBytes(r, q.rtmr3)).catch(() => false);
  return out;
}

/** Every check that needs no network and no Intel certificates. Runs in the browser too. */
export async function checkProof(p: OpinionProof): Promise<ProofChecks> {
  const s = p.signature;
  const hashes = await expectedSignedText(s.signature_kind, p.model, p.requestBody, p.responseBody)
    .then((t) => t === s.text)
    .catch(() => false);
  let signature = false;
  if (s.signing_algo === "ecdsa") {
    const sig = (s.signature.startsWith("0x") ? s.signature : `0x${s.signature}`) as Hex;
    signature = await recoverMessageAddress({ message: s.text, signature: sig })
      .then((who) => who.toLowerCase() === s.signing_address.toLowerCase())
      .catch(() => false);
  }
  const signer = s.signing_address.toLowerCase() === p.attested.signingAddress.toLowerCase();
  return { hashes, signature, signer, ...(await checkKey(p.attested, p.nonce)) };
}

export function allPassed(c: ProofChecks & { intel?: boolean }): boolean {
  return c.hashes && c.signature && c.signer && c.bindsKeyAndNonce && c.config && c.runtimeLog && c.notDebug && c.intel !== false;
}
