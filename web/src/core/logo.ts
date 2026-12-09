/**
 * Where the browser should load a token logo from. Remote logos go through
 * our /api/logo proxy so their hosts never see the visitor's IP address;
 * inline (data:) and same-site images load as they are. Returns null for
 * anything a browser couldn't load anyway, so the caller can show initials.
 */
export const LOGO_PROXY = "/api/logo";
/** Pixels to ask resizing CDNs for: twice the largest TokenGlyph (64 px). */
export const LOGO_PX = 128;

export function logoSrc(src: string | null | undefined): string | null {
  const s = src?.trim();
  if (!s) return null;
  if (/^data:image\//i.test(s)) return s;
  if (s.startsWith(LOGO_PROXY + "?")) return s;
  if (s.startsWith("/") && !s.startsWith("//")) return s;

  let raw = s;
  if (raw.startsWith("//")) raw = `https:${raw}`;
  // Token metadata often names IPFS and Arweave content by scheme.
  else if (/^ipfs:\/\//i.test(raw)) raw = `https://ipfs.io/ipfs/${raw.slice(7).replace(/^ipfs\//i, "")}`;
  else if (/^ar:\/\//i.test(raw)) raw = `https://arweave.net/${raw.slice(5)}`;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Browsers upgrade http images on an https page anyway; the proxy is https only.
  if (url.protocol === "http:") url.protocol = "https:";
  if (url.protocol !== "https:") return null;
  // DexScreener's image CDN resizes on request, and its URLs ask for 800 px:
  // an animated logo at that size can pass the proxy's 2 MB cap. A glyph is
  // at most 64 px, so ask for 128 (sharp at 2x) in whatever format suits.
  if (url.hostname === "cdn.dexscreener.com" && url.pathname.startsWith("/cms/images/")) {
    url.searchParams.set("width", String(LOGO_PX));
    url.searchParams.set("height", String(LOGO_PX));
    url.searchParams.set("format", "auto");
  }
  return `${LOGO_PROXY}?u=${encodeURIComponent(url.toString())}`;
}
