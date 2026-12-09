import { isChainId } from "@/core/chains";
import { CASHOUT_DEFAULT_USD, CASHOUT_MAX_USD, isCashoutDestination } from "@/core/intents";
import { BurialError } from "@/server/burial";
import { cashoutQuote } from "@/server/intents";
import { fail, ok } from "@/server/respond";

export const maxDuration = 30;

/** GET /api/intents/quote?chain=sol&address=<mint>&usd=100&to=usdc-base: a dry-run NEAR Intents cash-out quote. */
export async function GET(req: Request) {
  try {
    const p = new URL(req.url).searchParams;
    const chain = p.get("chain") ?? "";
    const address = (p.get("address") ?? "").trim();
    const usd = Math.round(Number(p.get("usd") ?? CASHOUT_DEFAULT_USD));
    const to = p.get("to") ?? "usdc-sol";
    if (!isChainId(chain) || !address) throw new BurialError("Give a chain and a token address.", "BAD_REQUEST");
    if (!Number.isFinite(usd) || usd < 1 || usd > CASHOUT_MAX_USD) throw new BurialError(`Quote between $1 and $${CASHOUT_MAX_USD.toLocaleString("en-US")}.`, "BAD_REQUEST");
    if (!isCashoutDestination(to)) throw new BurialError("Unknown destination.", "BAD_REQUEST");
    return ok(await cashoutQuote(chain, address, usd, to), 30);
  } catch (e) {
    return fail(e);
  }
}
