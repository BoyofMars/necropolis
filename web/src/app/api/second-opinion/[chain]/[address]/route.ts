import { fail, ok } from "@/server/respond";
import { secondOpinion } from "@/server/nearai";

export const maxDuration = 60;

/** GET /api/second-opinion/sol/<mint>: NEAR AI's signed second opinion on a token, with its proof. */
export async function GET(_req: Request, ctx: { params: Promise<{ chain: string; address: string }> }) {
  try {
    const { chain, address } = await ctx.params;
    const r = await secondOpinion(chain, decodeURIComponent(address));
    // "off" is never cached, so switching the key on takes effect at once.
    return ok(r, r.status === "ok" ? 6 * 3600 : 0);
  } catch (e) {
    return fail(e);
  }
}
