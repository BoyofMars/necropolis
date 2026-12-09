/**
 * Token-logo proxy. Visitors' browsers load logos from our domain, and this
 * fetches them from wherever a token's metadata points, so DexScreener's CDN,
 * IPFS gateways and the rest see our server instead of the visitor.
 *
 * A URL anyone can pass in is an SSRF risk, so every fetch is fenced:
 * https on port 443 only, no credentials in the URL, every resolved address
 * must be public (checked at connect time, so DNS rebinding can't slip past),
 * at most 3 redirects (each one re-checked), 9 s in all, 2 MB at most, and the
 * body has to be an image by its own bytes. The upstream Content-Type is never
 * echoed back.
 */
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

export class LogoError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "LogoError";
  }
}

export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const LOGO_MAX_REDIRECTS = 3;
export const LOGO_TIMEOUT_MS = 9_000;
const MAX_URL_LENGTH = 2_048;

// ---------------------------------------------------------------- addresses

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** IPv4 ranges that aren't the public internet (RFC 6890 and friends). */
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

function v4Public(n: number): boolean {
  for (const [base, bits] of V4_BLOCKED) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === ((v4ToInt(base)! & mask) >>> 0)) return false;
  }
  return true;
}

function v6ToBigInt(ip: string): bigint | null {
  if (ip.includes("%")) return null; // zone ids are link-local by definition
  let s = ip;
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two hextets.
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = v4ToInt(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

function v6In(n: bigint, prefix: string, bits: number): boolean {
  const shift = BigInt(128 - bits);
  return n >> shift === v6ToBigInt(prefix)! >> shift;
}

/**
 * True only for addresses on the public internet. Fails closed: anything it
 * can't parse is not public.
 */
export function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = v4ToInt(ip);
    return n !== null && v4Public(n);
  }
  if (kind === 6) {
    const n = v6ToBigInt(ip);
    if (n === null) return false;
    // IPv4-mapped (::ffff:a.b.c.d): judge the IPv4 address inside.
    if (n >> 32n === 0xffffn) return v4Public(Number(n & 0xffffffffn));
    // Only global unicast (2000::/3), minus the special blocks inside it.
    if (!v6In(n, "2000::", 3)) return false;
    if (v6In(n, "2001::", 23)) return false; // IETF protocol assignments, Teredo
    if (v6In(n, "2001:db8::", 32)) return false; // documentation
    if (v6In(n, "2002::", 16)) return false; // 6to4 wraps an IPv4 address
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- URLs

/**
 * Parse and fence a logo URL. Returns the URL to fetch or throws LogoError(400).
 * The WHATWG parser canonicalises odd IPv4 spellings (0x7f.1, 2130706433), so
 * an IP literal here is always dotted or bracketed.
 */
export function checkLogoUrl(raw: string | null | undefined): URL {
  if (!raw) throw new LogoError("missing url", 400);
  if (raw.length > MAX_URL_LENGTH) throw new LogoError("url too long", 400);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LogoError("not a url", 400);
  }
  if (url.protocol !== "https:") throw new LogoError("https only", 400);
  if (url.port && url.port !== "443") throw new LogoError("default port only", 400);
  if (url.username || url.password) throw new LogoError("no credentials in urls", 400);
  // "localhost." is localhost: drop the root dot before judging the name.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw new LogoError("no host", 400);
  if (isIP(host)) {
    if (!isPublicIp(host)) throw new LogoError("address not allowed", 400);
  } else if (!host.includes(".") || host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host)) {
    // Single-label and internal-only names. Anything else still meets the connect-time check.
    throw new LogoError("host not allowed", 400);
  }
  url.hash = "";
  return url;
}

// ---------------------------------------------------------------- bytes

export type LogoType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" | "image/x-icon" | "image/svg+xml";

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/**
 * What the bytes say the image is, or null. Raster formats are recognised by
 * their magic numbers; SVG only if the host also called it SVG, since it's
 * text and could otherwise be anything.
 */
export function sniffImage(b: Uint8Array, declared: string | undefined): LogoType | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "image/webp";
  if (ascii(b, 4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(b, 8, 12))) return "image/avif";
  if (startsWith(b, [0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  if ((declared ?? "").toLowerCase().split(";")[0].trim() === "image/svg+xml") {
    const head = new TextDecoder().decode(b.subarray(0, 1_024)).replace(/^﻿/, "").trimStart();
    if ((head.startsWith("<?xml") || head.startsWith("<svg") || head.startsWith("<!--")) && head.includes("<svg")) return "image/svg+xml";
  }
  return null;
}

// ---------------------------------------------------------------- fetch

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * dns.lookup that refuses non-public answers. Node calls it at connect time,
 * so the address we check is the address we connect to.
 */
export function guardedLookup(hostname: string, options: LookupOptions, cb: LookupCb): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err, "");
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((a) => !isPublicIp(a.address))) {
      const e: NodeJS.ErrnoException = new LogoError("address not allowed", 400);
      e.code = "ENOTPUBLIC";
      return cb(e, "");
    }
    if (options.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  });
}

function requestOnce(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        lookup: guardedLookup as unknown as typeof dnsLookup,
        signal,
        headers: {
          accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml;q=0.8,image/*;q=0.5",
          "accept-encoding": "identity",
          "user-agent": "necropolis/0.1 (logo proxy)",
        },
      },
      resolve,
    );
    req.on("error", reject);
  });
}

/** Read a body, giving up as soon as it passes `cap` bytes (declared or streamed). */
export async function readCapped(
  res: { headers: { "content-length"?: string }; destroy(): unknown } & AsyncIterable<unknown>,
  cap: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(res.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cap) {
    res.destroy();
    throw new LogoError("too large", 413);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += (chunk as Buffer).length;
    if (size > cap) {
      res.destroy();
      throw new LogoError("too large", 413);
    }
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export interface Logo {
  bytes: Uint8Array<ArrayBuffer>;
  type: LogoType;
}

/** Fetch a logo through the fences above. Throws LogoError. */
export async function fetchLogo(start: URL, signal: AbortSignal = AbortSignal.timeout(LOGO_TIMEOUT_MS)): Promise<Logo> {
  let url = start;
  for (let hop = 0; ; hop++) {
    let res: IncomingMessage;
    try {
      res = await requestOnce(url, signal);
    } catch (e) {
      if (e instanceof LogoError) throw e;
      if (signal.aborted) throw new LogoError("timed out", 504);
      throw new LogoError("host unreachable", 502);
    }
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hop >= LOGO_MAX_REDIRECTS) throw new LogoError("too many redirects", 502);
      url = checkLogoUrl(new URL(res.headers.location, url).toString());
      continue;
    }
    if (status !== 200) {
      res.resume();
      throw new LogoError(`host answered ${status}`, 502);
    }
    const bytes = await readCapped(res, LOGO_MAX_BYTES).catch((e) => {
      if (e instanceof LogoError) throw e;
      if (signal.aborted) throw new LogoError("timed out", 504);
      throw new LogoError("read failed", 502);
    });
    const type = sniffImage(bytes, res.headers["content-type"]);
    if (!type) throw new LogoError("not an image", 415);
    return { bytes, type };
  }
}

// ---------------------------------------------------------------- IPFS

/**
 * Public gateways that answer servers. ipfs.io, dweb.link and a few others
 * put a browser challenge in front of non-browser clients, which we don't try
 * to get past. IPFS content is addressed by its hash, so any gateway serves
 * the same bytes.
 */
export const IPFS_GATEWAYS = ["https://gateway.pinata.cloud", "https://ipfs.filebase.io", "https://4everland.io"];
const CID = /^[A-Za-z0-9]{32,128}$/;

/** The same IPFS content on our fallback gateways, or [] if `url` isn't IPFS content. */
export function ipfsFallbacks(url: URL): URL[] {
  let cid: string | undefined;
  let rest = "";
  const path = url.pathname.match(/^\/ipfs\/([^/]+)(\/.*)?$/);
  const sub = url.hostname.match(/^([^.]+)\.ipfs\./);
  if (path) [cid, rest] = [path[1], path[2] ?? ""];
  else if (sub) [cid, rest] = [sub[1], url.pathname === "/" ? "" : url.pathname];
  if (!cid || !CID.test(cid)) return [];
  return IPFS_GATEWAYS.map((g) => new URL(`${g}/ipfs/${cid}${rest}`)).filter(
    (u) => u.hostname !== url.hostname && u.pathname.startsWith(`/ipfs/${cid}`),
  );
}

/**
 * fetchLogo, then for IPFS content the fallback gateways, all inside one
 * time budget. A fence refusal (400) or an oversized image (413) is final.
 */
export async function fetchLogoAnywhere(url: URL): Promise<Logo> {
  const signal = AbortSignal.timeout(LOGO_TIMEOUT_MS);
  let last: unknown;
  for (const candidate of [url, ...ipfsFallbacks(url)]) {
    try {
      return await fetchLogo(candidate, signal);
    } catch (e) {
      last = e;
      if (!(e instanceof LogoError) || e.status === 400 || e.status === 413 || signal.aborted) throw e;
    }
  }
  throw last;
}
