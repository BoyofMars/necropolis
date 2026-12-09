/**
 * Did Intel sign this TDX quote? Checked in-app, without trusting NEAR AI:
 *
 *  1. The quote's attestation key signed its header and TD report.
 *  2. Intel's Quoting Enclave vouched for that key: its report data is
 *     SHA-256(attestation key ‖ QE authentication data).
 *  3. The platform's PCK certificate signed the Quoting Enclave's report.
 *  4. The PCK certificate chains, signature by signature, to the Intel SGX
 *     Root CA, pinned here by its public key, and every certificate is in date.
 *
 * Not checked here: Intel's TCB status for the platform (whether its firmware
 * has known advisories) and certificate revocation lists. Those need Intel's
 * collateral service; NEAR AI's verifier and SDK apply them.
 */
import { createHash, createPublicKey, verify, X509Certificate, type KeyObject } from "node:crypto";
import { parseTdxQuote, sameBytes } from "@/core/attest";

/**
 * SHA-256 of the Intel SGX Root CA's public key (DER SubjectPublicKeyInfo), as
 * published at certificates.trustedservices.intel.com/Intel_SGX_Provisioning_Certification_RootCA.cer.
 * Certificate SHA-256 fingerprint 44:A0:19:6B:…:B6:74:D3, valid to 2049.
 */
export const INTEL_SGX_ROOT_SPKI_SHA256 = "a0af031289f5d5d4132f9186068a7fc13628633ba235777472e29b6b6c67a49e";

const ECDSA_P256 = 2;
const QE_REPORT_CERT_DATA = 6;
const PCK_CHAIN_CERT_DATA = 5;
const QE_REPORT = 384;

export type IntelCheck = { ok: true; chain: string[] } | { ok: false; reason: string };

function p256(raw: Uint8Array): KeyObject {
  const b = Buffer.from(raw);
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b.subarray(0, 32).toString("base64url"), y: b.subarray(32, 64).toString("base64url") }, format: "jwk" });
}

function es256(data: Uint8Array, key: KeyObject, sig: Uint8Array): boolean {
  return verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig);
}

export function verifyIntelSignature(quoteBytes: Uint8Array, now: Date = new Date()): IntelCheck {
  try {
    const q = parseTdxQuote(quoteBytes);
    if ((quoteBytes[2] | (quoteBytes[3] << 8)) !== ECDSA_P256) return { ok: false, reason: "attestation key is not ECDSA P-256" };
    const r = Buffer.from(q.rest);
    let o = 4; // signature data length
    const sig = r.subarray(o, (o += 64));
    const ak = r.subarray(o, (o += 64));
    if (!es256(q.signed, p256(ak), sig)) return { ok: false, reason: "attestation key did not sign this quote" };

    if (r.readUInt16LE(o) !== QE_REPORT_CERT_DATA) return { ok: false, reason: "unexpected certification data" };
    o += 6;
    const qeReport = r.subarray(o, (o += QE_REPORT));
    const qeSig = r.subarray(o, (o += 64));
    const authLen = r.readUInt16LE(o);
    o += 2;
    const auth = r.subarray(o, (o += authLen));
    if (r.readUInt16LE(o) !== PCK_CHAIN_CERT_DATA) return { ok: false, reason: "no PCK certificate chain" };
    const chainLen = r.readUInt32LE(o + 2);
    o += 6;
    const pem = r.subarray(o, o + chainLen).toString("utf8");

    const bound = createHash("sha256").update(Buffer.concat([ak, auth])).digest();
    if (!sameBytes(qeReport.subarray(320, 352), bound)) return { ok: false, reason: "Quoting Enclave did not vouch for the attestation key" };

    const certs = (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((c) => new X509Certificate(c));
    if (certs.length < 2) return { ok: false, reason: "certificate chain too short" };
    if (!es256(qeReport, certs[0].publicKey, qeSig)) return { ok: false, reason: "PCK certificate did not sign the Quoting Enclave report" };
    for (let i = 0; i < certs.length; i++) {
      const c = certs[i];
      const issuer = certs[Math.min(i + 1, certs.length - 1)];
      if (!c.checkIssued(issuer) || !c.verify(issuer.publicKey)) return { ok: false, reason: `certificate ${i} is not signed by its issuer` };
      if (now < new Date(c.validFrom) || now > new Date(c.validTo)) return { ok: false, reason: `certificate ${i} is out of date` };
    }
    const root = certs[certs.length - 1];
    const spki = createHash("sha256").update(root.publicKey.export({ format: "der", type: "spki" })).digest("hex");
    if (spki !== INTEL_SGX_ROOT_SPKI_SHA256) return { ok: false, reason: "chain does not end at Intel's root" };

    return { ok: true, chain: certs.map((c) => /CN=([^\n,]+)/.exec(c.subject)?.[1] ?? "?") };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}
