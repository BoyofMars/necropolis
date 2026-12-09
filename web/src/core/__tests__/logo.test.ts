import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { logoSrc } from "@/core/logo";
import { checkLogoUrl, fetchLogo, guardedLookup, ipfsFallbacks, isPublicIp, LogoError, readCapped, sniffImage } from "@/server/logo";

const proxied = (u: string) => `/api/logo?u=${encodeURIComponent(u)}`;

describe("logoSrc: what the browser loads a token logo from", () => {
  it("sends remote logos through our proxy", () => {
    expect(logoSrc("https://dd.dexscreener.com/ds-data/tokens/solana/x.png")).toBe(proxied("https://dd.dexscreener.com/ds-data/tokens/solana/x.png"));
    expect(logoSrc("http://example.com/a.png")).toBe(proxied("https://example.com/a.png"));
    expect(logoSrc("//cdn.example.com/a.png")).toBe(proxied("https://cdn.example.com/a.png"));
    expect(logoSrc("ipfs://bafyabc/logo.png")).toBe(proxied("https://ipfs.io/ipfs/bafyabc/logo.png"));
    expect(logoSrc("ipfs://ipfs/bafyabc")).toBe(proxied("https://ipfs.io/ipfs/bafyabc"));
    expect(logoSrc("ar://txid123")).toBe(proxied("https://arweave.net/txid123"));
  });

  it("asks DexScreener's resizing CDN for 128 px instead of 800", () => {
    // Live, 2026-12-09: $KEYCAT's 800 px logo is over the 2 MB cap; at 128 px it's a 626 KB WebP.
    const cms = "https://cdn.dexscreener.com/cms/images/182bb8ca";
    expect(logoSrc(`${cms}?width=800&height=800&quality=95&format=auto`)).toBe(proxied(`${cms}?width=128&height=128&quality=95&format=auto`));
    expect(logoSrc(`${cms}?width=800&height=800&quality=95`)).toBe(proxied(`${cms}?width=128&height=128&quality=95&format=auto`));
    const other = "https://dd.dexscreener.com/ds-data/tokens/solana/x.png?size=lg";
    expect(logoSrc(other)).toBe(proxied(other));
  });

  it("leaves inline and same-site images alone", () => {
    const data = "data:image/svg+xml;base64,PHN2Zy8+";
    expect(logoSrc(data)).toBe(data);
    expect(logoSrc("/api/grave/1/image.svg")).toBe("/api/grave/1/image.svg");
    expect(logoSrc(proxied("https://a.example/x.png"))).toBe(proxied("https://a.example/x.png"));
  });

  it("returns null for what no browser should load, so initials show instead", () => {
    for (const s of [null, undefined, "", "   ", "javascript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd", "not a url"]) {
      expect(logoSrc(s)).toBeNull();
    }
  });
});

describe("isPublicIp", () => {
  it("accepts public addresses", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "104.16.0.1", "2606:4700::1111", "2a00:1450:4001::64", "::ffff:8.8.8.8"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
  });

  it("refuses loopback, private, link-local, metadata and reserved ranges, v4 and v6", () => {
    for (const ip of [
      "0.0.0.0", "127.0.0.1", "127.255.255.254", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
      "169.254.169.254", "100.64.0.1", "192.0.2.5", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:10.0.0.1",
      "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "64:ff9b::7f00:1", "2001:db8::1", "2002:7f00:1::1", "2001::1",
      "fe80::1%eth0", "not-an-ip", "1.2.3", "999.1.1.1",
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });
});

describe("checkLogoUrl", () => {
  it("accepts ordinary https logo URLs", () => {
    expect(checkLogoUrl("https://dd.dexscreener.com/a.png").hostname).toBe("dd.dexscreener.com");
    expect(checkLogoUrl("https://ipfs.io:443/ipfs/x#frag").toString()).toBe("https://ipfs.io/ipfs/x");
    expect(checkLogoUrl("https://1.1.1.1/x.png").hostname).toBe("1.1.1.1");
  });

  it("refuses anything that could reach our own network or isn't plain https", () => {
    for (const u of [
      null, "", "x".repeat(3000), "nope", "http://example.com/a.png", "ftp://example.com/a.png", "file:///etc/passwd",
      "https://example.com:8443/a.png", "https://user:pw@example.com/a.png",
      "https://localhost/a.png", "https://LOCALHOST./a.png", "https://intranet/a.png", "https://metadata.google.internal/x",
      "https://printer.local/x", "https://127.0.0.1/x", "https://2130706433/x", "https://0x7f.1/x", "https://0177.0.0.1/x",
      "https://169.254.169.254/latest/meta-data", "https://[::1]/x", "https://[::ffff:127.0.0.1]/x", "https://[fe80::1]/x",
      "https://10.0.0.1/x",
    ]) {
      expect(() => checkLogoUrl(u), String(u).slice(0, 60)).toThrow(LogoError);
    }
  });
});

describe("sniffImage: the bytes decide, not the host's Content-Type", () => {
  const bytes = (...b: number[]) => new Uint8Array([...b, ...new Array(16).fill(0)]);
  const text = (s: string) => new TextEncoder().encode(s);

  it("recognises raster formats by magic number", () => {
    expect(sniffImage(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "application/octet-stream")).toBe("image/png");
    expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0), undefined)).toBe("image/jpeg");
    expect(sniffImage(text("GIF89a......"), "text/plain")).toBe("image/gif");
    expect(sniffImage(text("RIFF\0\0\0\0WEBPVP8 "), undefined)).toBe("image/webp");
    expect(sniffImage(text("\0\0\0\x1cftypavif\0\0"), undefined)).toBe("image/avif");
    expect(sniffImage(bytes(0x00, 0x00, 0x01, 0x00), undefined)).toBe("image/x-icon");
  });

  it("takes SVG only when the host says SVG and it looks like SVG", () => {
    expect(sniffImage(text('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/svg+xml; charset=utf-8")).toBe("image/svg+xml");
    expect(sniffImage(text('﻿<?xml version="1.0"?><svg/>'), "image/svg+xml")).toBe("image/svg+xml");
    expect(sniffImage(text("<svg/>"), "text/html")).toBeNull();
    expect(sniffImage(text("<html><script>x</script></html>"), "image/svg+xml")).toBeNull();
  });

  it("refuses HTML and JSON even when they claim to be images", () => {
    expect(sniffImage(text("<!doctype html><html>"), "image/png")).toBeNull();
    expect(sniffImage(text('{"error":"nope"}'), "image/jpeg")).toBeNull();
    expect(sniffImage(new Uint8Array(0), "image/png")).toBeNull();
  });
});

describe("ipfsFallbacks: the same content hash on gateways that answer servers", () => {
  const CID0 = "QmYNtzsupdxbzduBkLNjjeE18itRUpj78hW3WTZuNHojEK";
  const CID1 = "bafkreihoa365hnkdahh5cmyjd5xtllria2gqik3m4g5undug5yst4yqbmq";
  const hrefs = (u: string) => ipfsFallbacks(new URL(u)).map(String);

  it("maps path-style gateway URLs, keeping any path inside the content", () => {
    expect(hrefs(`https://ipfs.io/ipfs/${CID0}`)).toEqual([
      `https://gateway.pinata.cloud/ipfs/${CID0}`,
      `https://ipfs.filebase.io/ipfs/${CID0}`,
      `https://4everland.io/ipfs/${CID0}`,
    ]);
    expect(hrefs(`https://ipfs.io/ipfs/${CID0}/logo.png?filename=x`)[0]).toBe(`https://gateway.pinata.cloud/ipfs/${CID0}/logo.png`);
  });

  it("maps subdomain-style gateway URLs", () => {
    expect(hrefs(`https://${CID1}.ipfs.dweb.link/`)[0]).toBe(`https://gateway.pinata.cloud/ipfs/${CID1}`);
  });

  it("skips the gateway the URL already uses", () => {
    expect(hrefs(`https://gateway.pinata.cloud/ipfs/${CID0}`)).toEqual([`https://ipfs.filebase.io/ipfs/${CID0}`, `https://4everland.io/ipfs/${CID0}`]);
  });

  it("leaves everything else alone", () => {
    expect(hrefs("https://dd.dexscreener.com/ds-data/tokens/solana/x.png")).toEqual([]);
    expect(hrefs("https://ipfs.io/ipfs/short")).toEqual([]);
    expect(hrefs("https://ipfs.io/ipns/example.eth")).toEqual([]);
  });
});

describe("readCapped: the size cap", () => {
  const body = (chunks: number[], headers: Record<string, string> = {}) =>
    Object.assign(Readable.from(chunks.map((n) => Buffer.alloc(n, 1))), { headers });

  it("reads a body under the cap", async () => {
    expect((await readCapped(body([400, 400]), 1_000)).byteLength).toBe(800);
  });

  it("refuses a body that declares more than the cap, before reading it", async () => {
    await expect(readCapped(body([10], { "content-length": "5000" }), 1_000)).rejects.toMatchObject({ status: 413 });
  });

  it("stops a body that streams past the cap without declaring its length", async () => {
    await expect(readCapped(body([600, 600, 600]), 1_000)).rejects.toMatchObject({ status: 413 });
  });
});

describe("the connect-time guard", () => {
  it("refuses a hostname that resolves to loopback", async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => guardedLookup("localhost", {}, (e) => resolve(e)));
    expect(err?.code).toBe("ENOTPUBLIC");
  });

  it("stops fetchLogo before it connects to a private address", async () => {
    // fetchLogo skips checkLogoUrl here, so only the DNS-time guard stands in the way.
    await expect(fetchLogo(new URL("https://localhost/logo.png"))).rejects.toMatchObject({ name: "LogoError", status: 400 });
  });
});
