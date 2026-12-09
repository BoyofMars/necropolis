import { graveSvg } from "@/core/graveArt";
import { CONTRACT_ID, nearView, type GraveJson, type PlotJson } from "@/core/near";

/**
 * NEP-177 media for grave NFTs: a live image derived from on-chain state.
 * `contract` is the Necropolis contract whose grave it is, since a contract's
 * `base_uri` names the route that serves it.
 */
export async function graveImage(id: string, contract = CONTRACT_ID): Promise<Response> {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 0) return new Response("bad grave id", { status: 400 });
  const g = await nearView<GraveJson | null>("get_grave", { grave_id: n }, contract).catch(() => null);
  if (!g) return new Response("grave not found", { status: 404 });
  const plot = await nearView<PlotJson | null>("get_plot", { plot_id: g.plot_id }, contract).catch(() => null);
  return new Response(graveSvg(g, plot), {
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, s-maxage=60, stale-while-revalidate=300",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
