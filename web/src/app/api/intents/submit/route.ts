import { submitEvmDeposit, type SubmitInput } from "@/server/intents";
import { body, fail, ok } from "@/server/respond";

/** POST {depositAddress, txHash}: tell 1Click about a deposit the wallet sent itself (Base), so the swap starts at once. */
export async function POST(req: Request) {
  try {
    return ok(await submitEvmDeposit(await body<SubmitInput>(req)), 0);
  } catch (e) {
    return fail(e);
  }
}