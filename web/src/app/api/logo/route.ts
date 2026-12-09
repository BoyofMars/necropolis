import type { NextRequest } from "next/server";
import { ProviderError, throttle } from "@/server/http";
import { checkLogoUrl, fetchLogoAnywhere, LogoError } from "@/server/logo";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * GET /api/logo?u=<https url>: a token logo, fetched by our server so the
 * logo's host never sees the visitor. The fences are in server/logo.ts.
 */
const HEADERS = {
  // An SVG opened directly can't run script or load anything.
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  // Other sites can't hotlink it: this is for our pages only.
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

export async function GET(req: NextRequest) {
  try {
    const url = checkLogoUrl(req.nextUrl.searchParams.get("u"));
    // Upstream fetches per instance; repeat views come from the CDN.
    await throttle("logo", 240, 2_000);
    const logo = await fetchLogoAnywhere(url);
    return new Response(logo.bytes, {
      headers: {
        ...HEADERS,
        "Content-Type": logo.type,
        "Content-Length": String(logo.bytes.byteLength),
        "Cache-Control": "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
      },
    });
  } catch (e) {
    const status = e instanceof LogoError ? e.status : e instanceof ProviderError && e.status === 429 ? 429 : 502;
    // A bad URL stays bad; a dead host gets another try in a few minutes.
    const cache = status === 400 ? "public, max-age=3600, s-maxage=86400" : status === 429 ? "no-store" : "public, max-age=300, s-maxage=300";
    return new Response(null, { status, headers: { ...HEADERS, "Cache-Control": cache } });
  }
}
