import { describe, expect, it } from "vitest";
import { contractEvents, failover, limiter, raiseSplitHolds, readRising, retrying, sameAddress, units, type RisingRecord, type TxOutcome } from "../verify-v2";
import recorded from "../../../testnet-v2-risings.json";

const V2 = "necropolis-v2.testnet";
const NGMI = "sol-devnet:bA2zfsHzXQU2QXNg38oBXcybBqHJBmR9KB9FXVoRJVy";
const ev = (event: string, data: Record<string, unknown>) => `EVENT_JSON:${JSON.stringify({ standard: "necropolis", version: "1.0.0", event, data: [data] })}`;

/** The NGMI rising (tx 9nuVCtnJ…) as an archival node returns it, trimmed to what the desk reads. */
const ngmiRising: TxOutcome = {
  receipts_outcome: [
    {
      outcome: {
        executor_id: V2,
        status: { SuccessReceiptId: "x" },
        logs: [
          ev("vitals_reported", { plot_id: NGMI, coroner: "necropolis-coroner-2.testnet", t: "1796828145" }),
          ev("vitals_agreed", { plot_id: NGMI, t: "1796828145", coroners: ["necropolis-sexton.testnet", "necropolis-coroner-2.testnet", "necropolis-coroner-3.testnet"] }),
        ],
      },
    },
    { outcome: { executor_id: "v1.signer-prod.testnet", status: { SuccessValue: "" }, logs: ["verify_foreign_transaction: predecessor=…"] } },
    {
      outcome: {
        executor_id: V2,
        status: { SuccessValue: "" },
        logs: [
          ev("market_verified", { plot_id: NGMI, venue: "RaydiumCpmm", proof_hash: "d856c17cba8558a359761a10fbbdeccb88485775c93f5697e5df052ce8aa120a" }),
          ev("risen", { plot_id: NGMI, event_id: 0 }),
        ],
      },
    },
  ],
};

describe("reading a rising's transaction", () => {
  it("finds who agreed, the rising and NEAR MPC's read", () => {
    const r = readRising(ngmiRising, V2, NGMI, 0);
    expect(r.risen).toBe(true);
    expect(r.coroners).toEqual(["necropolis-sexton.testnet", "necropolis-coroner-2.testnet", "necropolis-coroner-3.testnet"]);
    expect(r.proofHash).toBe("d856c17cba8558a359761a10fbbdeccb88485775c93f5697e5df052ce8aa120a");
  });

  it("doesn't count another event, another plot or another contract's logs", () => {
    expect(readRising(ngmiRising, V2, NGMI, 1).risen).toBe(false);
    expect(readRising(ngmiRising, V2, "sol-devnet:other", 0)).toEqual({ risen: false, coroners: [], proofHash: null });
    expect(readRising(ngmiRising, "impostor.testnet", NGMI, 0).risen).toBe(false);
  });

  it("ignores a failed receipt, since its state never landed", () => {
    const failed: TxOutcome = {
      receipts_outcome: ngmiRising.receipts_outcome.map((o) => (o.outcome.logs.some((l) => l.includes('"risen"')) ? { outcome: { ...o.outcome, status: { Failure: { panic: "x" } } } } : o)),
    };
    const r = readRising(failed, V2, NGMI, 0);
    expect(r.risen).toBe(false);
    expect(r.proofHash).toBeNull();
    expect(r.coroners).toHaveLength(3);
  });

  it("counts a coroner named twice once", () => {
    const twice: TxOutcome = {
      receipts_outcome: [{ outcome: { executor_id: V2, status: { SuccessValue: "" }, logs: [ev("vitals_agreed", { plot_id: NGMI, coroners: ["a.testnet", "a.testnet", "b.testnet"] })] } }],
    };
    expect(readRising(twice, V2, NGMI, 0).coroners).toEqual(["a.testnet", "b.testnet"]);
  });

  it("skips logs that aren't necropolis events", () => {
    const noisy: TxOutcome = {
      receipts_outcome: [
        {
          outcome: {
            executor_id: V2,
            status: { SuccessValue: "" },
            logs: ["plain text", "EVENT_JSON:{not json", `EVENT_JSON:${JSON.stringify({ standard: "nep171", event: "nft_mint", data: [{}] })}`, ev("risen", { plot_id: NGMI, event_id: 0 })],
          },
        },
      ],
    };
    expect(contractEvents(noisy, V2).map((e) => e.event)).toEqual(["risen"]);
  });
});

describe("the raise split", () => {
  it("holds for v2's real raises", () => {
    expect(raiseSplitHolds("40000000000000", "8000000000000", ["32000000000000", "8000000000000"], 2000)).toBe(true); // grave 0, Solana
    expect(raiseSplitHolds("50000000000000000000000", "10000000000000000000000", ["40000000000000000000000", "10000000000000000000000"], 2000)).toBe(true); // grave 4, NEAR
  });

  it("fails when the owner is shorted or the tithe isn't 20%", () => {
    expect(raiseSplitHolds("100", "20", ["79", "20"], 2000)).toBe(false);
    expect(raiseSplitHolds("100", "10", ["90", "10"], 2000)).toBe(false);
    expect(raiseSplitHolds("100", "20", ["80"], 2000)).toBe(false);
  });
});

describe("helpers", () => {
  it("prints token amounts in whole units", () => {
    expect(units("250000000000000000000000", 18)).toBe("250,000");
    expect(units("728935541", 6)).toBe("728.93");
    expect(units("3000500000000000000000", 18)).toBe("3,000.5");
    expect(units(0n, 6)).toBe("0");
  });

  it("compares Solana addresses exactly and EVM ones without case", () => {
    expect(sameAddress("evm", "0x98225C001F611A727A755E6945F430578A172C74", "0x98225c001f611a727a755e6945f430578a172c74")).toBe(true);
    expect(sameAddress("solana", "56voANFki957hoLek5rJgyEiKj1dmBiGEMSugVixg7pY", "56voanfki957holek5rjgyeikj1dmbigemsugvixg7py")).toBe(false);
  });
});

describe("polite RPC", () => {
  it("keeps at most n calls in flight", async () => {
    const gate = limiter(2);
    let inFlight = 0;
    let peak = 0;
    const job = () =>
      gate(async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      });
    await Promise.all(Array.from({ length: 7 }, job));
    expect(peak).toBe(2);
  });

  it("starts calls at least gapMs apart", async () => {
    const gate = limiter(4, 20);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 4 }, () => gate(async () => void starts.push(Date.now()))));
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(15);
  });

  it("moves to the other RPC only when one rate-limits", async () => {
    const urls = ["a", "b"];
    const asked: string[] = [];
    const limitedAt = (bad: string) => (url: string) => (asked.push(url), url === bad ? Promise.reject(new Error("429: Rate limits exceeded")) : Promise.resolve(url));
    await expect(failover(urls, 0, limitedAt("a"))).resolves.toBe("b");
    await expect(failover(urls, 1, limitedAt("a"))).resolves.toBe("b");
    expect(asked).toEqual(["a", "b", "b"]);
    await expect(failover(urls, 0, () => Promise.reject(new Error("UNKNOWN_ACCOUNT")))).rejects.toThrow("UNKNOWN_ACCOUNT");
    await expect(failover(urls, 0, () => Promise.reject(new Error("HTTP 429")))).rejects.toThrow("429");
  });

  it("retries a rate-limited call, and only that", async () => {
    let n = 0;
    await expect(retrying(async () => (++n < 3 ? Promise.reject(new Error("NEAR RPC HTTP 429")) : "ok"), 4, 1)).resolves.toBe("ok");
    expect(n).toBe(3);
    let m = 0;
    await expect(retrying(async () => Promise.reject(new Error(`UNKNOWN_ACCOUNT ${++m}`)), 4, 1)).rejects.toThrow("UNKNOWN_ACCOUNT 1");
    await expect(retrying(async () => Promise.reject(new Error("Rate limits exceeded")), 2, 1)).rejects.toThrow("Rate limits exceeded");
    // In a browser a 429 without CORS headers is only a failed fetch.
    let k = 0;
    await expect(retrying(async () => (++k < 2 ? Promise.reject(new TypeError("Failed to fetch")) : "ok"), 3, 1)).resolves.toBe("ok");
  });
});

describe("the recorded risings", () => {
  const r = recorded as { contract: string; risings: RisingRecord[] };
  it("name v2, one transaction per event", () => {
    expect(r.contract).toBe(V2);
    const ids = r.risings.map((x) => x.event_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const x of r.risings) {
      expect(x.tx).toMatch(/^[1-9A-HJ-NP-Za-km-z]{43,44}$/);
      expect(x.sender).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)*\.testnet$/);
    }
  });
});
