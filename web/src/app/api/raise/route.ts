/**
 * Raise a risen grave.
 *
 *  { graveId }                                  anyone may ask. The payout goes to the
 *                                               grave's owner, or the payout address
 *                                               the owner set.
 *  { graveId, recipient, nonce, signature }     a one-time destination for this raise
 *                                               only, signed by the owner's wallet. The
 *                                               contract checks the signature and nonce
 *                                               itself; the same checks run here first,
 *                                               so a forged request costs the Sexton no gas.
 *    + intents: true                            the recipient is a NEAR Intents deposit
 *                                               address: 1Click hears about the payout
 *                                               as soon as it is broadcast.
 *  { graveId, step: "args" }                    for an owner raising from its own NEAR
 *  { graveId, step: "broadcast" }               account: the payout's chain fields, then
 *                                               broadcast what the MPC network signed.
 */
import type { ChainId } from "@/core/chains";
import { actionMessage, registry } from "@/core/near";
import { canonicalPayout, signerKind } from "@/lib/ownerAction";
import { BurialError } from "@/server/burial";
import { submitDeposit } from "@/server/intents";
import { broadcastSigned, raiseChainArgs, raiseGrave } from "@/server/payouts";
import { body, fail, ok } from "@/server/respond";
import { walletSignatureValid } from "@/server/walletsig";

export const maxDuration = 60;

interface Input {
  graveId: number;
  recipient?: string;
  nonce?: number;
  signature?: string;
  intents?: boolean;
  step?: "args" | "broadcast";
}

/** The contract's refusals, in words the owner can act on. */
const REASONS: [RegExp, string][] = [
  [/invalid owner signature/, "The signature doesn't match this grave's owner."],
  [/stale or reused signature nonce/, "That signature was already used. Sign again."],
  [/already been raised/, "This grave is already raised."],
  [/has not risen/, "This grave's plot has not risen."],
  [/invalid NEAR account id|invalid base58|invalid hex|expected 32 bytes|invalid address/i, "The contract refused that address."],
];

export async function POST(req: Request) {
  try {
    const i = await body<Input>(req);
    const graveId = Number(i.graveId);
    if (!Number.isInteger(graveId) || graveId < 0) throw new BurialError("Bad grave id.", "BAD_GRAVE");
    if (i.step === "args") return ok(await raiseChainArgs(graveId));
    if (i.step === "broadcast") {
      const r = await broadcastSigned(`raise:${graveId}`);
      const deposit = r.txs.find((t) => t !== "already-broadcast");
      if (i.intents && deposit) await submitDeposit(r.payout.recipient, deposit);
      return ok(r);
    }
    if (i.recipient === undefined || i.recipient === null) return ok(await raiseGrave(graveId));

    if (typeof i.recipient !== "string" || i.recipient.length > 100) throw new BurialError("Bad recipient.", "BAD_RECIPIENT");
    const nonce = i.nonce;
    if (typeof nonce !== "number" || !Number.isInteger(nonce) || nonce < 0) throw new BurialError("Bad nonce.", "BAD_NONCE");
    if (typeof i.signature !== "string" || i.signature.length === 0 || i.signature.length > 200) throw new BurialError("Bad signature.", "BAD_SIGNATURE");

    const g = await registry.grave(graveId);
    if (!g) throw new BurialError("Grave not found.", "NOT_FOUND", 404);
    if (signerKind(g.owner_id) === "near") {
      throw new BurialError("This grave is owned by a named NEAR account, which raises it from its own wallet.", "NAMED_OWNER");
    }
    let recipient: string;
    try {
      recipient = canonicalPayout(g.chain as ChainId, i.recipient);
    } catch (e) {
      throw new BurialError((e as Error).message, "BAD_RECIPIENT");
    }
    if (Number(await registry.nonce(g.owner_id)) !== nonce) throw new BurialError("That signature was already used. Sign again.", "STALE_NONCE");
    const message = actionMessage("raise_grave", graveId, [["recipient", recipient]], nonce);
    if (!(await walletSignatureValid(g.owner_id, message, i.signature))) {
      throw new BurialError("The signature doesn't match this grave's owner.", "BAD_SIGNATURE");
    }

    let res: Awaited<ReturnType<typeof raiseGrave>>;
    try {
      res = await raiseGrave(graveId, { recipient, auth: { nonce, signature: i.signature } });
    } catch (e) {
      const reason = REASONS.find(([re]) => re.test((e as Error).message ?? ""))?.[1];
      throw reason ? new BurialError(reason, "REJECTED", 400) : e;
    }
    // 1Click also watches the chain; telling it now just starts the swap sooner.
    const deposit = res.txs.find((t) => t !== "already-broadcast");
    if (i.intents && deposit) await submitDeposit(recipient, deposit);
    return ok({ ...res, recipient });
  } catch (e) {
    return fail(e);
  }
}
