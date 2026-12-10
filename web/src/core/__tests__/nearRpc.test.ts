import { KeyPair, KeyPairSigner, actions, baseEncode, createTransaction } from "near-api-js";
import { InvalidTransactionError } from "near-api-js/rpc-errors";
import { describe, expect, it, vi } from "vitest";
import { TxLookupProvider, reached, sendOrLookUp, txHashOf } from "@/server/nearRpc";

const HASH = "GEdGYQ6dxd9MmoSZcawf7nHwBbEFub3kQ4N6A8n9f4GQ";
const FAST = { slowMs: 30, everyMs: 10, giveUpMs: 80 };
const after = <T>(ms: number, v: () => T) => new Promise<T>((resolve) => setTimeout(() => resolve(v()), ms));
const failAfter = (ms: number, e: unknown) => new Promise<never>((_, reject) => setTimeout(() => reject(e), ms));

describe("sending a coroner's transaction", () => {
  it("takes a quick send's answer and looks nothing up", async () => {
    const lookUp = vi.fn(async () => "found");
    await expect(sendOrLookUp(async () => "sent", lookUp, HASH, FAST)).resolves.toBe("sent");
    expect(lookUp).not.toHaveBeenCalled();
  });

  it("takes the transaction's outcome when the RPC fails a send that ran", async () => {
    // dRPC's HTTP 500, which near-api-js reports as "Internal server error"
    await expect(sendOrLookUp(() => failAfter(5, new Error("Internal server error")), async () => "found", HASH, FAST)).resolves.toBe("found");
  });

  it("doesn't wait out a slow send once the transaction has run", async () => {
    const start = Date.now();
    await expect(sendOrLookUp(() => after(600, () => "sent"), async () => "found", HASH, FAST)).resolves.toBe("found");
    expect(Date.now() - start).toBeLessThan(400);
  });

  it("throws a rejection as it is when the transaction never ran, so the caller can sign again", async () => {
    const rejection = new InvalidTransactionError();
    const lookUp = vi.fn(async () => null);
    await expect(sendOrLookUp(() => failAfter(5, rejection), lookUp, HASH, FAST)).rejects.toBe(rejection);
    expect(lookUp).toHaveBeenCalledTimes(1);
  });

  it("takes the outcome of a re-sent transaction that is refused because it already ran", async () => {
    await expect(sendOrLookUp(() => failAfter(5, new InvalidTransactionError()), async () => "found", HASH, FAST)).resolves.toBe("found");
  });

  it("fails, naming the transaction, once it doesn't turn up", async () => {
    const start = Date.now();
    const err = await sendOrLookUp(() => failAfter(5, new Error("Internal server error")), async () => null, HASH, FAST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Internal server error");
    expect((err as { nearTx?: string }).nearTx).toBe(HASH);
    // a send that fails is looked up at once, not after slowMs
    expect(Date.now() - start).toBeGreaterThanOrEqual(FAST.giveUpMs);
  });

  it("lets a send still pending when it stops looking answer for itself", async () => {
    await expect(sendOrLookUp(() => after(200, () => "sent"), async () => null, HASH, FAST)).resolves.toBe("sent");
  });

  it("keeps looking while a look-up itself fails", async () => {
    let n = 0;
    const lookUp = async () => {
      n += 1;
      if (n < 3) throw new Error("Timeout error");
      return "found";
    };
    await expect(sendOrLookUp(() => failAfter(5, new Error("Internal server error")), lookUp, HASH, FAST)).resolves.toBe("found");
  });
});

describe("a looked-up transaction", () => {
  it("counts only once it has reached what the send waited for", () => {
    expect(reached("FINAL", "EXECUTED_OPTIMISTIC")).toBe(true);
    expect(reached("EXECUTED_OPTIMISTIC", "EXECUTED_OPTIMISTIC")).toBe(true);
    expect(reached("EXECUTED", "EXECUTED_OPTIMISTIC")).toBe(true);
    expect(reached("INCLUDED", "EXECUTED_OPTIMISTIC")).toBe(false);
    // later in the order, but not executed
    expect(reached("INCLUDED_FINAL", "EXECUTED_OPTIMISTIC")).toBe(false);
    expect(reached("EXECUTED_OPTIMISTIC", "FINAL")).toBe(false);
    expect(reached("INCLUDED_FINAL", "INCLUDED")).toBe(true);
    expect(reached(undefined, "NONE")).toBe(false);
  });

  it("is how the Sexton sends too, looking up sooner than its routes time out", async () => {
    vi.stubEnv("SEXTON_NEAR_ACCOUNT", "necropolis-sexton.testnet");
    vi.stubEnv("SEXTON_NEAR_PRIVATE_KEY", KeyPair.fromRandom("ed25519").toString());
    try {
      const { sextonNear, SEXTON_LOOK_UP } = await import("@/server/sexton");
      expect(sextonNear().provider).toBeInstanceOf(TxLookupProvider);
      // the shortest Sexton routes that send to NEAR allow 30 s
      expect(SEXTON_LOOK_UP.slowMs).toBeLessThan(30_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("is found by the hash near-api-js signs", async () => {
    const key = KeyPair.fromRandom("ed25519");
    const tx = createTransaction(
      "necropolis-coroner-2.testnet",
      key.getPublicKey(),
      "necropolis-v2.testnet",
      7n,
      [actions.functionCall("observe", { plot_id: "sol-devnet:x" }, 50_000_000_000_000n, 0n)],
      new Uint8Array(32).fill(9),
    );
    const { txHash, signedTransaction } = await new KeyPairSigner(key).signTransaction(tx);
    expect(txHashOf(signedTransaction)).toBe(baseEncode(txHash));
  });
});
