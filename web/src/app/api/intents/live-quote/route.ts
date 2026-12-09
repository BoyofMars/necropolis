import { liveQuote, type LiveQuoteInput } from "@/server/intents";
import { body, fail, ok } from "@/server/respond";

export const maxDuration = 30;

/** POST {chain, token, amount, to, recipient, refundTo}: a live 1Click quote with its own deposit address, exactly as 1Click signed it. Addresses travel in the body, never the URL. */
export async function POST(req: Request) {
  try {
    return ok(await liveQuote(await body<LiveQuoteInput>(req)), 0);
  } catch (e) {
    return fail(e);
  }
}