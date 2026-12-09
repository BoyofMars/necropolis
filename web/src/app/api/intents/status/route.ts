import { swapStatus, type StatusInput } from "@/server/intents";
import { body, fail, ok } from "@/server/respond";

/** POST {depositAddress}: where a cash-out swap stands, from 1Click. */
export async function POST(req: Request) {
  try {
    return ok(await swapStatus(await body<StatusInput>(req)), 0);
  } catch (e) {
    return fail(e);
  }
}