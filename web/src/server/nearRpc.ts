/**
 * A NEAR RPC provider that checks a transaction's outcome on chain instead of
 * taking an RPC's error for it.
 *
 * Public RPCs sometimes fail a send that worked. In the v2 e2e run
 * (2026-12-09) dRPC answered coroner reports with HTTP 500. near-api-js
 * re-sends the same signed transaction 12 times with backoff, about two
 * minutes in all, then throws "Internal server error". Meanwhile the report
 * had executed within seconds and counted toward the quorum. The coroner was
 * blocked for those two minutes and logged a failure.
 *
 * So when a send hasn't answered within `slowMs`, or fails with anything but
 * a rejection of the transaction itself, this provider looks the transaction
 * up by its hash, through a second provider that gives up quickly. The
 * transaction's outcome wins over the RPC's answer.
 */
import { createHash } from "node:crypto";
import { JsonRpcProvider, baseEncode, type SignedTransaction } from "near-api-js";
import { InvalidTransactionError, TransactionExecutionError } from "near-api-js/rpc-errors";

type Outcome = Awaited<ReturnType<JsonRpcProvider["sendTransactionUntil"]>>;
type WaitUntil = Parameters<JsonRpcProvider["sendTransactionUntil"]>[1];

export interface LookUpTiming {
  /** how long a send may take before the transaction is looked up beside it */
  slowMs: number;
  /** how often to look it up after that */
  everyMs: number;
  /** how long to keep looking once the send is slow or failed */
  giveUpMs: number;
}

export const LOOK_UP_TIMING: LookUpTiming = { slowMs: 20_000, everyMs: 3_000, giveUpMs: 60_000 };

/** A transaction's hash: base58 of the SHA-256 of the borsh-encoded transaction, as near-api-js signs it. */
export function txHashOf(signed: SignedTransaction): string {
  return baseEncode(createHash("sha256").update(signed.transaction.encode()).digest());
}

/** The RPC refused the transaction itself (a bad nonce, expired, invalid): unless it ran before, the caller may sign it again. */
export function isRejection(e: unknown): boolean {
  return e instanceof InvalidTransactionError || e instanceof TransactionExecutionError;
}

// nearcore's TxExecutionStatus, in order
const STATUSES = ["NONE", "INCLUDED", "EXECUTED_OPTIMISTIC", "INCLUDED_FINAL", "EXECUTED", "FINAL"];
const EXECUTED = ["EXECUTED_OPTIMISTIC", "EXECUTED", "FINAL"];

/** Whether a transaction whose status is `status` has reached what a send waiting for `waitUntil` returns. */
export function reached(status: string | undefined, waitUntil: string): boolean {
  if (!status || !STATUSES.includes(status)) return false;
  // INCLUDED_FINAL comes after EXECUTED_OPTIMISTIC, but needn't have executed
  if (EXECUTED.includes(waitUntil) && !EXECUTED.includes(status)) return false;
  return STATUSES.indexOf(status) >= STATUSES.indexOf(waitUntil);
}

function tagged(e: unknown, hash: string): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  return Object.assign(err, { nearTx: hash });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Send, and look the transaction up by hash if the send is slow or fails.
 * Resolves with the send's answer or the transaction's outcome, whichever
 * comes first. A rejection is thrown as it is, unless the transaction is
 * found (a re-sent transaction that already ran is refused for its nonce).
 * Any other error is thrown, tagged with the hash as `nearTx`, only once the
 * transaction hasn't turned up for `giveUpMs`. If the send is still pending
 * then, its own answer decides.
 */
export async function sendOrLookUp<T>(
  send: () => Promise<T>,
  lookUp: () => Promise<T | null>,
  hash: string,
  timing: LookUpTiming = LOOK_UP_TIMING,
): Promise<T> {
  const state: { settled?: { ok: T } | { err: unknown } } = {};
  const sending = send().then(
    (ok) => void (state.settled = { ok }),
    (err: unknown) => void (state.settled = { err }),
  );
  await Promise.race([sending, sleep(timing.slowMs)]);
  const deadline = Date.now() + timing.giveUpMs;
  for (;;) {
    const s = state.settled;
    if (s && "ok" in s) return s.ok;
    const found = await lookUp().catch(() => null);
    if (found) return found;
    if (s && isRejection(s.err)) throw s.err;
    if (Date.now() >= deadline) {
      if (s) throw tagged(s.err, hash);
      await sending;
      continue;
    }
    await Promise.race([sending, sleep(timing.everyMs)]);
  }
}

/** A JSON-RPC provider whose sends are checked by hash (see above). The coroner runner and the Sexton send through it. */
export class TxLookupProvider extends JsonRpcProvider {
  private readonly lookUps: JsonRpcProvider;

  constructor(
    url: string,
    private readonly timing: LookUpTiming = LOOK_UP_TIMING,
  ) {
    super({ url });
    // a look-up that fails is tried again on the next round, so don't wait on retries
    this.lookUps = new JsonRpcProvider({ url }, { retries: 2, wait: 500, backoff: 1.5 });
  }

  override async sendTransactionUntil(signed: SignedTransaction, waitUntil: WaitUntil): Promise<Outcome> {
    const hash = txHashOf(signed);
    return sendOrLookUp(
      () => super.sendTransactionUntil(signed, waitUntil),
      async () => {
        // NONE answers at once: an unknown hash is UNKNOWN_TRANSACTION, not a long wait for a 408
        const o = await this.lookUps.viewTransactionStatus({ txHash: hash, accountId: signed.transaction.signerId, waitUntil: "NONE" });
        return reached(o.final_execution_status, waitUntil) ? o : null;
      },
      hash,
      this.timing,
    );
  }
}
