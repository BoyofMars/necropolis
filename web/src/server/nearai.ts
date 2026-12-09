/**
 * Ask NEAR AI Cloud for a second opinion on a token, and prove where it came from.
 *
 * The flow follows docs.near.ai/cloud/verification:
 *  1. Fetch the model's attestation with a fresh nonce, and verify a model key
 *     before asking anything: Intel signed the quote, and the quote binds that
 *     key and our nonce.
 *  2. Ask the model, routed to that key (X-Model-Pub-Key), keeping the exact
 *     request and response bytes.
 *  3. Fetch the reply's signature and check it covers those bytes and was made
 *     by the attested key.
 *
 * Off unless NEAR_AI_API_KEY is set. Answers are cached per token for 12 hours,
 * and each server instance asks at most NEAR_AI_DAILY_CAP times a day.
 */
import { randomBytes } from "node:crypto";
import { hexToBytes, type TdxEvent } from "@/core/attest";
import { normalizeToken, type ChainId } from "@/core/chains";
import { diagnose } from "@/core/death";
import {
  allPassed,
  checkKey,
  checkProof,
  NEAR_AI_MODEL,
  opinionEvidence,
  opinionMessages,
  parseVerdict,
  type AttestedKey,
  type OpinionProof,
  type SecondOpinion,
} from "@/core/nearai";
import { BurialError } from "./burial";
import { getDossier } from "./dossier";
import { cached, ProviderError, throttle } from "./http";
import { verifyIntelSignature } from "./tdx";

const API = "https://cloud-api.near.ai/v1";
const PROVIDER = "NEAR AI";
const UA = "necropolis/0.1";
const TTL_MS = 12 * 3_600_000;

function apiKey(): string | undefined {
  return process.env.NEAR_AI_API_KEY?.trim() || undefined;
}

export function secondOpinionEnabled(): boolean {
  return Boolean(apiKey());
}

// --- cost guard: a per-instance daily cap on top of the per-token cache
const g = globalThis as unknown as { __nearAiSpend?: { day: number; count: number }; __nearAiInflight?: Map<string, Promise<SecondOpinion>> };
function spend() {
  const cap = Number(process.env.NEAR_AI_DAILY_CAP ?? 300);
  const day = Math.floor(Date.now() / 86_400_000);
  const s = (g.__nearAiSpend ??= { day, count: 0 });
  if (s.day !== day) Object.assign(s, { day, count: 0 });
  if (s.count >= cap) throw new BurialError("The second coroner has seen enough bodies for today. Try again tomorrow.", "BUDGET", 429);
  s.count++;
}

async function call(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; ok: boolean; text: string }> {
  const { timeoutMs = 20_000, ...rest } = init;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${API}${path}`, { ...rest, signal: ctrl.signal, cache: "no-store" });
    return { status: res.status, ok: res.ok, text: await res.text() };
  } catch (e) {
    throw new ProviderError(PROVIDER, (e as Error).name === "AbortError" ? "timed out" : (e as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

interface RawEvidence {
  signing_address: string;
  signing_algo: string;
  signing_public_key?: string;
  request_nonce?: string;
  intel_quote: string;
  event_log: string | TdxEvent[];
  info?: { tcb_info?: string | { app_compose?: string } };
}

interface Report {
  gateway_attestation: RawEvidence;
  model_attestations?: RawEvidence[];
}

const parsed = <T>(v: string | T): T => (typeof v === "string" ? (JSON.parse(v) as T) : v);

function attestedKey(e: RawEvidence, source: AttestedKey["source"]): AttestedKey {
  const tcb = e.info?.tcb_info ? parsed<{ app_compose?: string }>(e.info.tcb_info) : {};
  return {
    source,
    signingAddress: e.signing_address,
    quote: e.intel_quote,
    appCompose: tcb.app_compose ?? "",
    eventLog: parsed<TdxEvent[]>(e.event_log ?? []).filter((x) => x.imr === 3),
  };
}

async function verifyKey(e: RawEvidence, source: AttestedKey["source"], nonce: string) {
  const key = attestedKey(e, source);
  const local = await checkKey(key, nonce);
  const intel = verifyIntelSignature(hexToBytes(key.quote));
  const ok = e.signing_algo === "ecdsa" && e.request_nonce === nonce && intel.ok && Object.values(local).every(Boolean);
  return { key, local, intel, ok };
}

async function attestation(nonce: string): Promise<Report> {
  const qs = new URLSearchParams({ model: NEAR_AI_MODEL, provider: "near", include_tls_fingerprint: "false", signing_algo: "ecdsa", nonce });
  const r = await call(`/attestation/report?${qs}`, { headers: { accept: "application/json", "x-no-aliasing": "true", "user-agent": UA } });
  if (!r.ok) throw new ProviderError(PROVIDER, `attestation HTTP ${r.status}`, r.status);
  return JSON.parse(r.text) as Report;
}

async function complete(key: string, publicKey: string, messages: ReturnType<typeof opinionMessages>) {
  const requestBody = JSON.stringify({
    model: NEAR_AI_MODEL,
    messages,
    temperature: 0.2,
    max_tokens: 1200,
    thinking_token_budget: 512,
    response_format: { type: "json_object" },
  });
  const r = await call("/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: "application/json",
      "accept-encoding": "identity",
      "x-no-aliasing": "true",
      "x-model-pub-key": publicKey,
      "user-agent": UA,
    },
    body: requestBody,
    timeoutMs: 45_000,
  });
  if (!r.ok) {
    console.error(`NEAR AI completion failed: HTTP ${r.status} ${r.text.slice(0, 300)}`);
    if (r.status === 401 || r.status === 403) throw new BurialError("NEAR AI rejected this site's API key.", "NEAR_AI_KEY", 503);
    if (r.status === 402) throw new BurialError("The NEAR AI account behind this site is out of credits.", "NO_CREDITS", 503);
    throw new ProviderError(PROVIDER, `HTTP ${r.status}`, r.status);
  }
  const json = JSON.parse(r.text) as { id?: string; choices?: { message?: { content?: string } }[] };
  if (!json.id) throw new ProviderError(PROVIDER, "reply has no id");
  return { requestBody, responseBody: r.text, chatId: json.id, content: json.choices?.[0]?.message?.content ?? "" };
}

async function signature(key: string, chatId: string): Promise<OpinionProof["signature"]> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await call(`/signature/${encodeURIComponent(chatId)}?signing_algo=ecdsa`, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": UA },
      timeoutMs: 10_000,
    });
    if (r.status === 404) {
      await new Promise((res) => setTimeout(res, 750));
      continue;
    }
    if (!r.ok) throw new ProviderError(PROVIDER, `signature HTTP ${r.status}`, r.status);
    const j = JSON.parse(r.text) as OpinionProof["signature"] & { error_code?: string; message?: string };
    if (j.error_code) throw new ProviderError(PROVIDER, `signature unavailable (${j.error_code})`);
    return { text: j.text, signature: j.signature, signing_address: j.signing_address, signing_algo: j.signing_algo, signature_kind: j.signature_kind };
  }
  throw new ProviderError(PROVIDER, "signature not found");
}

async function ask(chain: ChainId, address: string, key: string): Promise<SecondOpinion> {
  const dossier = await getDossier(chain, address, { history: true, safety: true });
  const d = diagnose(dossier);
  spend();
  await throttle(PROVIDER, 6, 3_000);

  // 1. verify a model key before asking
  const nonce = randomBytes(32).toString("hex");
  const report = await attestation(nonce);
  let chosen: Awaited<ReturnType<typeof verifyKey>> | undefined;
  let publicKey = "";
  for (const c of report.model_attestations ?? []) {
    if (!c.signing_public_key) continue;
    const v = await verifyKey(c, "model", nonce);
    if (v.ok) {
      chosen = v;
      publicKey = c.signing_public_key;
      break;
    }
  }
  if (!chosen) throw new BurialError("NEAR AI's enclave evidence didn't verify, so we didn't ask it.", "UNATTESTED", 502);

  // 2. ask, keeping the exact bytes
  const reply = await complete(key, publicKey, opinionMessages(opinionEvidence(dossier, d)));

  // 3. the signature, from the model enclave or (if the gateway re-signed) the gateway enclave
  const sig = await signature(key, reply.chatId);
  const attested = sig.signature_kind === "gateway" ? await verifyKey(report.gateway_attestation, "gateway", nonce) : chosen;
  const proof: OpinionProof = {
    model: NEAR_AI_MODEL,
    chatId: reply.chatId,
    requestBody: reply.requestBody,
    responseBody: reply.responseBody,
    signature: sig,
    nonce,
    attested: attested.key,
  };
  const local = await checkProof(proof);
  const checks = {
    ...local,
    intel: attested.intel.ok,
    intelChain: attested.intel.ok ? attested.intel.chain : undefined,
    intelReason: attested.intel.ok ? undefined : attested.intel.reason,
  };
  return {
    status: "ok",
    symbol: dossier.profile.symbol,
    askedAt: new Date().toISOString(),
    ours: { condition: d.condition, deathScore: d.deathScore },
    verdict: parseVerdict(reply.content, d.condition),
    checks,
    verified: allPassed(checks),
    proof,
  };
}

export async function secondOpinion(chain: string, address: string): Promise<SecondOpinion> {
  const key = apiKey();
  if (!key) return { status: "off" };
  const ref = normalizeToken(chain, address);
  const id = `nearai:${ref.chain}:${ref.address}`;
  const inflight = (g.__nearAiInflight ??= new Map());
  const running = inflight.get(id);
  if (running) return running;
  const p = cached(id, TTL_MS, () => ask(ref.chain, ref.address, key)).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}
