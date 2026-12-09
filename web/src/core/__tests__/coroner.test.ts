import { describe, expect, it } from "vitest";
import { coronerAccounts, parseAppraisalKey, parseGravePath, parseReportKey, shouldAppraise, shouldReport, waitingOn } from "@/core/coroner";
import { gravePath, plotId } from "@/core/near";

const ME = "necropolis-coroner-2.testnet";
const SEXTON = "necropolis-sexton.testnet";
const OTHER = "necropolis-coroner-3.testnet";
const Q = { min_coroners: 2, max_report_age_secs: 600 };
const NOW = 1_800_000_000;
const MINT = "3gkxUqqFfRtaB1U6Zo5gorDz8Nji9LwpM8GSKvdeErnC";
const OWNER = "4J6gz2goKLLnvkMoZvQTLPEGeXxeCLu7Esi5rXYihoe3";

describe("reading the contract's waiting reports", () => {
  it("parses grave paths the way the contract writes them", () => {
    expect(parseGravePath(gravePath("sol-devnet", MINT, OWNER, 1_234_567))).toEqual({ chain: "sol-devnet", token: MINT, owner: OWNER, nonce: 1_234_567 });
    const evm = gravePath("base-sepolia", "0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", 0);
    expect(parseGravePath(evm)?.chain).toBe("base-sepolia");
  });

  it("refuses anything that isn't a grave path", () => {
    expect(parseGravePath("ossuary/v1/sol-devnet")).toBeNull();
    expect(parseGravePath(`bag/v1/ethereum/${MINT}/${OWNER}/1`)).toBeNull();
    expect(parseGravePath(`bag/v1/sol-devnet/${MINT}/${OWNER}/01`)).toBeNull();
    expect(parseGravePath(`bag/v1/sol-devnet/${MINT}/${OWNER}/4294967296`)).toBeNull();
    expect(parseGravePath(`bag/v1/sol-devnet/${MINT}/${OWNER}/1/extra`)).toBeNull();
  });

  it("splits storage keys into what is waiting and who reported it", () => {
    const path = gravePath("sol-devnet", MINT, OWNER, 7);
    expect(parseAppraisalKey(`apr:${path}#${SEXTON}`)).toEqual({ path, coroner: SEXTON });
    expect(parseReportKey(`vit:rep:${plotId("sol-devnet", MINT)}/${SEXTON}`)).toEqual({ plotId: `sol-devnet:${MINT}`, coroner: SEXTON });
    for (const bad of ["apr:", `apr:#${SEXTON}`, `apr:${path}#`, "vit:cfg", `vit:rep:/${SEXTON}`, "vit:rep:sol-devnet:x/"]) {
      expect(parseAppraisalKey(bad) ?? parseReportKey(bad)).toBeNull();
    }
  });

  it("lists what others are waiting on and this coroner hasn't reported", () => {
    const keys = [
      { path: "a", coroner: SEXTON },
      { path: "b", coroner: SEXTON },
      { path: "b", coroner: ME },
      { path: "c", coroner: ME },
      null,
    ];
    // "b" still lists: our appraisal may be stale, `shouldAppraise` decides
    expect(waitingOn(keys, (k) => k.path, ME)).toEqual(["a", "b"]);
  });
});

describe("when to appraise a burial", () => {
  it("appraises a burial another coroner is waiting on", () => {
    expect(shouldAppraise([{ coroner: SEXTON, at: NOW - 5 }], ME, Q, NOW)).toBe(true);
  });

  it("doesn't appraise twice while its own appraisal still counts", () => {
    expect(shouldAppraise([{ coroner: SEXTON, at: NOW - 5 }, { coroner: ME, at: NOW - 30 }], ME, Q, NOW)).toBe(false);
  });

  it("appraises again once its own appraisal is about to expire", () => {
    expect(shouldAppraise([{ coroner: SEXTON, at: NOW - 5 }, { coroner: ME, at: NOW - 560 }], ME, Q, NOW)).toBe(true);
  });

  it("leaves alone a burial nobody else is waiting on any more", () => {
    expect(shouldAppraise([{ coroner: SEXTON, at: NOW - 590 }], ME, Q, NOW)).toBe(false);
    expect(shouldAppraise([{ coroner: ME, at: NOW - 900 }], ME, Q, NOW)).toBe(false);
    expect(shouldAppraise([], ME, Q, NOW)).toBe(false);
  });
});

describe("when to report a plot's vital signs", () => {
  it("reports when another coroner's report of this moment waits", () => {
    expect(shouldReport([{ coroner: SEXTON, t: NOW - 20 }], ME, Q, NOW)).toBe(true);
  });

  it("doesn't report against a report too old to count with ours", () => {
    expect(shouldReport([{ coroner: SEXTON, t: NOW - 580 }], ME, Q, NOW)).toBe(false);
  });

  it("doesn't report again while its waiting report already counts with theirs", () => {
    expect(shouldReport([{ coroner: SEXTON, t: NOW - 20 }, { coroner: ME, t: NOW - 10 }], ME, Q, NOW)).toBe(false);
  });

  it("replaces its own stale report with a fresh one", () => {
    expect(shouldReport([{ coroner: SEXTON, t: NOW - 20 }, { coroner: ME, t: NOW - 700 }], ME, Q, NOW)).toBe(true);
  });

  it("reports when a third coroner, not this one, is the only other report", () => {
    expect(shouldReport([{ coroner: OTHER, t: NOW - 3 }], ME, Q, NOW)).toBe(true);
  });

  it("never files a report that isn't later than its last one", () => {
    expect(shouldReport([{ coroner: SEXTON, t: NOW + 30 }, { coroner: ME, t: NOW + 1_000 }], ME, Q, NOW)).toBe(false);
  });
});

describe("a runner signing for several coroners", () => {
  it("takes every --account, repeated or comma-listed, in order and once each", () => {
    const argv = ["--account", "a.testnet,b.testnet", "--once", "--account=c.testnet", "--account", "a.testnet"];
    expect(coronerAccounts(argv, {})).toEqual(["a.testnet", "b.testnet", "c.testnet"]);
  });

  it("falls back to CORONER_NEAR_ACCOUNTS, then CORONER_NEAR_ACCOUNT", () => {
    expect(coronerAccounts([], { CORONER_NEAR_ACCOUNTS: "a.testnet, b.testnet c.testnet", CORONER_NEAR_ACCOUNT: "z.testnet" })).toEqual([
      "a.testnet",
      "b.testnet",
      "c.testnet",
    ]);
    expect(coronerAccounts([], { CORONER_NEAR_ACCOUNT: "z.testnet" })).toEqual(["z.testnet"]);
    expect(coronerAccounts(["--account", "x.testnet"], { CORONER_NEAR_ACCOUNTS: "a.testnet" })).toEqual(["x.testnet"]);
  });

  it("names nobody when nothing is configured, and never takes a flag for an account", () => {
    expect(coronerAccounts([], {})).toEqual([]);
    expect(coronerAccounts(["--account", "--once"], {})).toEqual([]);
  });

  it("lets each coroner of a quorum of three report on its own", () => {
    const q3 = { min_coroners: 3, max_report_age_secs: 600 };
    // the Sexton reported; both other coroners still have to
    expect(shouldReport([{ coroner: SEXTON, t: NOW - 5 }], ME, q3, NOW)).toBe(true);
    expect(shouldReport([{ coroner: SEXTON, t: NOW - 5 }], OTHER, q3, NOW)).toBe(true);
    // one of them did: the last one completes the quorum, the first waits
    const two = [{ coroner: SEXTON, t: NOW - 5 }, { coroner: ME, t: NOW - 2 }];
    expect(shouldReport(two, OTHER, q3, NOW)).toBe(true);
    expect(shouldReport(two, ME, q3, NOW)).toBe(false);
  });
});