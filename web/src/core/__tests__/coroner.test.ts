import { describe, expect, it } from "vitest";
import {
  appraisalWindowSecs,
  coronerAccounts,
  isLateAnswer,
  NEAR_APPRAISAL_SECS,
  parseAppraisalKey,
  parseGravePath,
  parseReportKey,
  shouldAppraise,
  shouldReport,
  waitingOn,
} from "@/core/coroner";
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
    // an amount belongs on NEAR-coin paths only, and a NEAR-coin path always has one
    expect(parseGravePath(`bag/v1/sol-devnet/${MINT}/${OWNER}/1/1000`)).toBeNull();
    expect(parseGravePath("bag/v1/near/deadcoin.bagyard.testnet/bagyard.testnet/1")).toBeNull();
    expect(parseGravePath("bag/v1/near/deadcoin.bagyard.testnet/bagyard.testnet/1/0")).toBeNull();
  });

  it("parses a NEAR coin's path, which names the amount (near::near_grave_path)", () => {
    // grave 3 on necropolis-v2.testnet
    const path = "bag/v1/near/deadcoin.bagyard.testnet/bagyard.testnet/1/100000000000000000000000";
    expect(parseGravePath(path)).toEqual({
      chain: "near",
      token: "deadcoin.bagyard.testnet",
      owner: "bagyard.testnet",
      nonce: 1,
      amount: "100000000000000000000000",
    });
    expect(appraisalWindowSecs(path, { min_coroners: 3, max_report_age_secs: 90 })).toBe(NEAR_APPRAISAL_SECS);
    expect(appraisalWindowSecs(gravePath("sol-devnet", MINT, OWNER, 1), { min_coroners: 3, max_report_age_secs: 90 })).toBe(90);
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

  it("keeps a NEAR coin's appraisal fresh for its longer window", () => {
    const q = { min_coroners: 3, max_report_age_secs: 90 };
    // 5 minutes old: stale for a Solana burial, still counting for a NEAR coin the holder hasn't sent yet
    expect(shouldAppraise([{ coroner: SEXTON, at: NOW - 300 }], ME, q, NOW)).toBe(false);
    expect(shouldAppraise([{ coroner: SEXTON, at: NOW - 300 }], ME, q, NOW, NEAR_APPRAISAL_SECS)).toBe(true);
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

describe("a report that answered the last round late", () => {
  // From the v2 e2e run (necropolis-v2.testnet, quorum 3 of 4 within 90 s): the
  // Sexton, coroner-2 and coroner-4 agreed on 1796909892 (DssRMK8f…, BeganStirring);
  // coroner-3's answer, taken at 1796909893, landed after it (7MsAVfr3…). The
  // other runners took it for a new round and agreed a StillStirring of their own
  // 15 s later, without the Sexton (GEdGYQ6d…).
  const q = { min_coroners: 3, max_report_age_secs: 90 };
  const agreed = 1_796_909_892;
  const late = [{ coroner: OTHER, t: agreed + 1 }];

  it("is not a new moment to report on", () => {
    expect(isLateAnswer(agreed + 1, agreed, q)).toBe(true);
    expect(isLateAnswer(agreed - 5, agreed, q)).toBe(true);
    expect(shouldReport(late, ME, q, agreed + 14, agreed)).toBe(false);
    expect(shouldReport(late, SEXTON, q, agreed + 14, agreed)).toBe(false);
  });

  it("was answered before the fix", () => {
    expect(shouldReport(late, ME, q, agreed + 14)).toBe(true);
  });

  it("doesn't hide the next round, which opens later than any late answer", () => {
    // the Sexton's next séance, 125 s on: the late answer is still waiting beside it
    const next = [...late, { coroner: SEXTON, t: agreed + 125 }];
    expect(isLateAnswer(agreed + 125, agreed, q)).toBe(false);
    expect(shouldReport(next, ME, q, agreed + 130, agreed)).toBe(true);
  });

  it("makes the coroner that filed it report the next round afresh", () => {
    // a séance 60 s on (the route's spacing is 55 s): the late answer, 59 s
    // older, is within 90 s of it, so the contract would count the stale report
    const next = [...late, { coroner: SEXTON, t: agreed + 60 }];
    expect(shouldReport(next, OTHER, q, agreed + 65)).toBe(false);
    expect(shouldReport(next, OTHER, q, agreed + 65, agreed)).toBe(true);
  });

  it("only applies once the plot has an observation", () => {
    expect(isLateAnswer(agreed, undefined, q)).toBe(false);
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