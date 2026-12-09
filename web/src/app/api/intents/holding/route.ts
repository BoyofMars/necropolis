import { holding, type HoldingInput } from "@/server/intents";
import { body, fail, ok } from "@/server/respond";

/** POST {chain, token, owner}: what a wallet holds of a coin on mainnet, and for Solana what the browser needs to build the transfer. */
export async function POST(req: Request) {
  try {
    return ok(await holding(await body<HoldingInput>(req)), 0);
  } catch (e) {
    return fail(e);
  }
}