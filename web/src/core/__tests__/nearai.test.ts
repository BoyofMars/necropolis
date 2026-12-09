import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { verifyIntelSignature } from "@/server/tdx";
import { configMatches, expectedSignedText, hexToBytes, isDebugTd, parseTdxQuote, replayRtmr3, reportDataBinds, sameBytes, type TdxEvent } from "../attest";
import { diagnose } from "../death";
import { checkKey, checkProof, NEAR_AI_MODEL, opinionEvidence, parseVerdict, type AttestedKey, type OpinionProof } from "../nearai";
import type { TokenDossier } from "../vitals";
// A real model attestation from GET cloud-api.near.ai/v1/attestation/report (public, no key), 9 December 2026.
import fixture from "./fixtures/nearai-attestation.json";

const key: AttestedKey = {
  source: "model",
  signingAddress: fixture.signing_address,
  quote: fixture.intel_quote,
  appCompose: fixture.app_compose,
  eventLog: (fixture.event_log as TdxEvent[]).filter((e) => e.imr === 3),
};
const quote = () => parseTdxQuote(hexToBytes(fixture.intel_quote));
const CAPTURED = new Date(fixture.capturedAt);

describe("reading a NEAR AI TDX quote", () => {
  it("binds the model's signing address and our nonce", () => {
    const q = quote();
    expect(q.version).toBe(4);
    expect(reportDataBinds(q.reportData, fixture.signing_address, fixture.nonce)).toBe(true);
    expect(reportDataBinds(q.reportData, fixture.signing_address, "11".repeat(32))).toBe(false);
    expect(reportDataBinds(q.reportData, "0x" + "22".repeat(20), fixture.nonce)).toBe(false);
  });

  it("measures the configuration and replays the runtime log", async () => {
    const q = quote();
    expect(await configMatches(q.mrConfigId, fixture.app_compose)).toBe(true);
    expect(await configMatches(q.mrConfigId, fixture.app_compose + " ")).toBe(false);
    expect(sameBytes(await replayRtmr3(key.eventLog), q.rtmr3)).toBe(true);
    expect(sameBytes(await replayRtmr3(key.eventLog.slice(1)), q.rtmr3)).toBe(false);
    expect(isDebugTd(q.tdAttributes)).toBe(false);
    expect(await checkKey(key, fixture.nonce)).toEqual({ bindsKeyAndNonce: true, config: true, runtimeLog: true, notDebug: true });
  });

  it("chains to Intel's root, and notices tampering", () => {
    const good = verifyIntelSignature(hexToBytes(fixture.intel_quote), CAPTURED);
    expect(good).toEqual({ ok: true, chain: ["Intel SGX PCK Certificate", "Intel SGX PCK Platform CA", "Intel SGX Root CA"] });

    const tampered = hexToBytes(fixture.intel_quote);
    tampered[48 + 520] ^= 1; // one bit of report data
    expect(verifyIntelSignature(tampered, CAPTURED)).toMatchObject({ ok: false, reason: "attestation key did not sign this quote" });
    expect(verifyIntelSignature(hexToBytes(fixture.intel_quote), new Date("2070-01-01"))).toMatchObject({ ok: false });
  });
});

describe("checking a signed reply", () => {
  // A stand-in enclave key, so the test can sign. The quote above doesn't bind it.
  const enclave = privateKeyToAccount(generatePrivateKey());
  const requestBody = JSON.stringify({ model: NEAR_AI_MODEL, messages: [{ role: "user", content: "Is $BONK dead?" }] });
  const responseBody = '{"id":"abc","choices":[{"message":{"content":"{\\"condition\\":\\"ALIVE\\"}"}}]}';

  async function signed(overrides: Partial<OpinionProof> = {}): Promise<OpinionProof> {
    const text = await expectedSignedText("provider_tee", NEAR_AI_MODEL, requestBody, responseBody);
    return {
      model: NEAR_AI_MODEL,
      chatId: "abc",
      requestBody,
      responseBody,
      signature: { text, signature: await enclave.signMessage({ message: text }), signing_address: enclave.address, signing_algo: "ecdsa", signature_kind: "provider_tee" },
      nonce: fixture.nonce,
      attested: { ...key, signingAddress: enclave.address },
      ...overrides,
    };
  }

  it("signs model:sha256(request):sha256(response)", async () => {
    expect(await expectedSignedText("gateway", NEAR_AI_MODEL, "abc", "")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await expectedSignedText("provider_tee", "m", "abc", "")).toMatch(/^m:ba7816bf.*:e3b0c442/);
  });

  it("accepts the exact bytes from the attested key", async () => {
    const c = await checkProof(await signed());
    expect(c).toMatchObject({ hashes: true, signature: true, signer: true });
    // the real quote binds the real enclave key, not this stand-in
    expect(c.bindsKeyAndNonce).toBe(false);
  });

  it("rejects an edited reply, a forged signature and a different key", async () => {
    const p = await signed();
    expect((await checkProof({ ...p, responseBody: p.responseBody.replace("ALIVE", "DEAD") })).hashes).toBe(false);
    const other = privateKeyToAccount(generatePrivateKey());
    const forged = { ...p.signature, signature: await other.signMessage({ message: p.signature.text }) };
    expect((await checkProof({ ...p, signature: forged })).signature).toBe(false);
    expect((await checkProof({ ...p, attested: key })).signer).toBe(false);
  });
});

describe("the AI coroner's verdict", () => {
  it("reads JSON, fenced or not, and decides agreement itself", () => {
    expect(parseVerdict('{"condition":"DEAD","agree":false,"confidence":"high","reasoning":"No trades in 40 days."}', "DEAD")).toEqual({
      condition: "DEAD",
      agree: true,
      confidence: "high",
      reasoning: "No trades in 40 days.",
    });
    const v = parseVerdict('```json\n{"condition":"fading","confidence":"sure","reasoning":"  Some   life left. "}\n```', "DEAD");
    expect(v).toMatchObject({ condition: "FADING", agree: false, confidence: "medium", reasoning: "Some life left." });
    expect(parseVerdict(JSON.stringify({ condition: "ALIVE", reasoning: "word ".repeat(200) }), "ALIVE").reasoning.split(" ").length).toBe(70);
    expect(() => parseVerdict('{"condition":"ZOMBIE"}', "DEAD")).toThrow();
    expect(() => parseVerdict("I think it's dead.", "DEAD")).toThrow();
  });

  it("sends only rounded public numbers and the first verdict", () => {
    const dossier: TokenDossier = {
      profile: { ref: { chain: "sol-devnet", address: "x" }, name: "Test", symbol: "TEST" },
      vitals: { liquidityUsd: { value: 1234.5678, source: "dexscreener", observedAt: 0 } },
      history: [],
      historySource: "simulated",
      fetchedAt: 0,
      gaps: [],
    };
    const e = opinionEvidence(dossier, diagnose(dossier));
    expect(e.token).toMatchObject({ symbol: "TEST", testnet: true, simulatedHistory: true });
    expect(e.now.liquidityUsd).toBe(1230);
    expect(e.history).toBeUndefined();
    expect(e.firstCoroner.condition).toBe("UNKNOWN");
  });
});
