/**
 * Checks on NEAR AI Cloud evidence that need nothing but WebCrypto, so they run
 * the same in the browser and on the server:
 *
 *  - the text a signed reply must carry: `[model:]sha256(request):sha256(response)`
 *  - what an Intel TDX quote says: which key its report data binds, which
 *    configuration it measured, and what its runtime log must replay to.
 *
 * Reading a quote is not the same as trusting it. Whether Intel signed the
 * quote is checked separately, on the server (server/tdx.ts).
 *
 * Layouts follow docs.near.ai/cloud/verification and Intel's TDX DCAP quote
 * format (quote v4; v5 adds a 6-byte body descriptor after the header).
 */

export type SignatureKind = "provider_tee" | "gateway";

export interface TdxEvent {
  imr: number;
  event_type: number;
  event: string;
  event_payload?: string;
  digest?: string;
}

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.replace(/^0x/i, "");
  if (h.length % 2 || /[^0-9a-f]/i.test(h)) throw new Error("not hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

async function digest(alg: "SHA-256" | "SHA-384", data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(alg, data as Uint8Array<ArrayBuffer>));
}

export async function sha256Hex(text: string): Promise<string> {
  return bytesToHex(await digest("SHA-256", utf8(text)));
}

/** The exact text NEAR AI signs for one reply, given the bytes that went over the wire. */
export async function expectedSignedText(kind: SignatureKind, model: string, requestBody: string, responseBody: string): Promise<string> {
  const hashes = `${await sha256Hex(requestBody)}:${await sha256Hex(responseBody)}`;
  return kind === "provider_tee" ? `${model}:${hashes}` : hashes;
}

/** The fields of a TDX quote's TD report that these checks read. */
export interface TdReport {
  version: number;
  /** Header plus report body: the bytes Intel's attestation key signs. */
  signed: Uint8Array;
  /** Everything after the body: signature, attestation key and certification data. */
  rest: Uint8Array;
  tdAttributes: Uint8Array;
  mrConfigId: Uint8Array;
  rtmr3: Uint8Array;
  reportData: Uint8Array;
}

const HEADER = 48;
const BODY = 584;
const TDX = 0x81;

export function parseTdxQuote(quote: Uint8Array): TdReport {
  if (quote.length < HEADER + BODY + 6) throw new Error("quote too short");
  const u16 = (o: number) => quote[o] | (quote[o + 1] << 8);
  const u32 = (o: number) => (quote[o] | (quote[o + 1] << 8) | (quote[o + 2] << 16) | (quote[o + 3] << 24)) >>> 0;
  const version = u16(0);
  if (version !== 4 && version !== 5) throw new Error(`unsupported quote version ${version}`);
  if (u32(4) !== TDX) throw new Error("not a TDX quote");
  const at = version === 5 ? HEADER + 6 : HEADER;
  const body = quote.subarray(at, at + BODY);
  return {
    version,
    signed: quote.subarray(0, at + BODY),
    rest: quote.subarray(at + BODY),
    tdAttributes: body.subarray(120, 128),
    mrConfigId: body.subarray(184, 232),
    rtmr3: body.subarray(472, 520),
    reportData: body.subarray(520, 584),
  };
}

/**
 * NEAR's report data: the signing address zero-padded to 32 bytes, then the
 * client's 32-byte nonce (no TLS binding requested).
 */
export function reportDataBinds(reportData: Uint8Array, signingAddress: string, nonce: string): boolean {
  const address = hexToBytes(signingAddress);
  const n = hexToBytes(nonce);
  if (address.length !== 20 || n.length !== 32 || reportData.length !== 64) return false;
  const want = new Uint8Array(64);
  want.set(address, 0);
  want.set(n, 32);
  return sameBytes(reportData, want);
}

/** MRCONFIGID is 0x01, then SHA-256 of the raw app_compose text, then 15 zero bytes. */
export async function configMatches(mrConfigId: Uint8Array, appCompose: string): Promise<boolean> {
  const want = new Uint8Array(48);
  want[0] = 1;
  want.set(await digest("SHA-256", utf8(appCompose)), 1);
  return sameBytes(mrConfigId, want);
}

/** Replay the IMR 3 events: each digest is SHA-384(type LE32 ‖ ":" ‖ event ‖ ":" ‖ payload). */
export async function replayRtmr3(events: TdxEvent[]): Promise<Uint8Array> {
  let rtmr: Uint8Array = new Uint8Array(48);
  for (const e of events) {
    if (e.imr !== 3) continue;
    const name = utf8(e.event);
    const payload = e.event_payload ? hexToBytes(e.event_payload) : new Uint8Array();
    const buf = new Uint8Array(4 + 1 + name.length + 1 + payload.length);
    new DataView(buf.buffer).setUint32(0, e.event_type >>> 0, true);
    buf[4] = 0x3a;
    buf.set(name, 5);
    buf[5 + name.length] = 0x3a;
    buf.set(payload, 6 + name.length);
    const d = await digest("SHA-384", buf);
    if (e.digest && !sameBytes(hexToBytes(e.digest), d)) throw new Error(`event digest mismatch: ${e.event}`);
    const next = new Uint8Array(96);
    next.set(rtmr, 0);
    next.set(d, 48);
    rtmr = await digest("SHA-384", next);
  }
  return rtmr;
}

/** Bit 0 of TDATTRIBUTES is DEBUG: a debuggable TD's memory can be read by the host. */
export function isDebugTd(tdAttributes: Uint8Array): boolean {
  return (tdAttributes[0] & 1) === 1;
}
