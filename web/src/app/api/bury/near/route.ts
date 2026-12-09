/**
 * Open a NEAR-coin burial: check it and file the Sexton's appraisal. The
 * holder's wallet sends the coin itself, with `ft_transfer_call`, once the
 * coroners' quorum has appraised it (`get_near_burial` says when).
 */
import { prepareNearBurial, type NearPrepareInput } from "@/server/nearBurial";
import { body, fail, ok } from "@/server/respond";

export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    return ok(await prepareNearBurial(await body<NearPrepareInput>(req)));
  } catch (e) {
    return fail(e);
  }
}
