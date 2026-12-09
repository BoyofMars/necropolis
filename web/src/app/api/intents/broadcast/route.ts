import { broadcastDeposit, type BroadcastInput } from "@/server/intents";
import { body, fail, ok } from "@/server/respond";

export const maxDuration = 60;

/** POST {tx, depositAddress, lastValidBlockHeight}: relay a wallet-signed Solana deposit to mainnet, wait for it, then tell 1Click. */
export async function POST(req: Request) {
  try {
    return ok(await broadcastDeposit(await body<BroadcastInput>(req)), 0);
  } catch (e) {
    return fail(e);
  }
}