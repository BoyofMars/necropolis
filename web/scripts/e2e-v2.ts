/**
 * Live end-to-end test of the v2 ritual on NEAR testnet and Solana devnet, under
 * the coroner quorum. One command takes a fresh test coin all the way through:
 *
 *   faucet → bury a holder coin, whose grave earns $BONES
 *          → bury a fresh coin, which opens its plot
 *          → séance rounds until the fresh coin RISES (the quorum completes each round)
 *          → raise each of its graves (payouts built by the contract, signed by NEAR MPC)
 *          → claim the holder grave's $BONES share of the rising
 *          → check that every payout landed, to the token
 *
 *   npx tsx --env-file=.env.local scripts/e2e-v2.ts
 *
 * Options:
 *   --rise <SYMBOL>     the coin to raise (default: the first Solana test coin with no plot yet)
 *   --hold <SYMBOL>     the coin whose grave holds $BONES through the rising (default COPIUM)
 *   --user <name>       the test wallet, kept in .e2e-<name>.json (gitignored; default v2)
 *   --contract <id>     default V2_CONTRACT_ID, else necropolis-v2.testnet. Testnet v2 contracts only.
 *   --coroners <a,b>    the coroners to run here (default: every coroner but the Sexton that has a
 *                       key in ~/.near-credentials/testnet)
 *   --near-rpcs <u,v>   NEAR RPCs for those coroners, handed out in turn (default: dRPC, FastNEAR)
 *   --no-coroners       the coroners already run elsewhere
 *   --rounds <n>        séance rounds before giving up (default 10)
 *   --out <file>        also write every transaction to a JSON file
 *
 * The Sexton is played through the app's own route handlers, in this process: no
 * server is needed, and the code under test is this checkout's. Its keys come from
 * .env.local and are never printed. The other coroners run as child processes of
 * scripts/coroner.ts, one per coroner, each reading NEAR through its own RPC: a
 * quorum sharing one free-tier RPC gets rate-limited (HTTP 429) and misses rounds,
 * which is what stalled the first v2 rising on 2026-12-09. They get none of the
 * Sexton's settings.
 *
 * Costs devnet SOL (the Sexton pays every Solana fee and token-account rent) and
 * testnet NEAR gas. Each full run uses up one test coin, because a risen plot takes
 * no new burials. When none is left, add a coin to src/core/testnet.ts and run
 * scripts/create-test-bags.ts sol.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import type { GraveJson, PlotStateJson, QuorumJson } from "../src/core/near";
import type { TestBag } from "../src/core/testnet";

const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const CONTRACT = opt("contract") ?? process.env.V2_CONTRACT_ID ?? "necropolis-v2.testnet";
const CORONER_RPCS = (opt("near-rpcs") ?? "https://near-testnet.drpc.org,https://rpc.testnet.fastnear.com").split(",");
const EPITAPH = "Buried by the v2 end-to-end test.";
/** What a coroner process must not inherit from the Sexton's environment. */
const SEXTON_ONLY = /^(SEXTON_|CORONER_|NEXT_PUBLIC_|V2_CONTRACT_ID$|SOLANA_|BASE_|NEAR_)|SECRET|PRIVATE|PASSWORD|TOKEN|API_KEY/i;

const t0 = Date.now();
const log = (...m: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...m);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const present = (xs: (string | undefined)[]) => xs.filter((x): x is string => !!x && x !== "already-broadcast");

/** Every transaction of the run, step by step. */
interface Step {
  step: string;
  near: string[];
  solana: string[];
}
const steps: Step[] = [];
const record = (step: string, near: (string | undefined)[], solana: (string | undefined)[] = []) =>
  steps.push({ step, near: present(near), solana: present(solana) });

/** Checks that failed. The run goes on where it can, and fails at the end. */
const failures: string[] = [];
function check(ok: boolean, what: string) {
  log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
}

// ------------------------------------------------------------------ coroners

/** What a coroner process reported, parsed from its output. */
interface CoronerAct {
  at: number;
  coroner: string;
  kind: string;
  target: string;
  outcome: string;
  hash?: string;
}
const acts: CoronerAct[] = [];

interface Coroner {
  account: string;
  child: ChildProcess;
  ready: boolean;
  tail: string[];
}

const short = (account: string) => account.replace(/^necropolis-/, "").replace(/\.testnet$/, "");

function eachLine(stream: Readable | null, onLine: (line: string) => void) {
  let rest = "";
  stream?.on("data", (d: Buffer) => {
    const parts = (rest + d.toString("utf8")).split(/\r?\n/);
    rest = parts.pop() ?? "";
    for (const p of parts) if (p.trim()) onLine(p);
  });
}

/** One coroner in a process of its own, reading NEAR through `rpc`. */
function startCoroner(account: string, rpc: string): Coroner {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SEXTON_ONLY.test(k))) as NodeJS.ProcessEnv;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "scripts/coroner.ts", "--account", account, "--contract", CONTRACT, "--interval", "10", "--near-rpc", rpc],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const c: Coroner = { account, child, ready: false, tail: [] };
  const onLine = (line: string) => {
    if (/bigint: Failed to load bindings/.test(line)) return;
    c.tail = [...c.tail.slice(-19), line];
    if (line.includes(` on ${CONTRACT}: quorum `)) c.ready = true;
    const m = line.match(/^\[[^\]]+\]\s*(appraise|observe_market|observe) (\S+): (.*?)(?:\s+https:\/\/\S+\/txns\/(\w+))?$/);
    if (m) acts.push({ at: Date.now(), coroner: account, kind: m[1], target: m[2], outcome: m[3], hash: m[4] });
    log(`  ${short(account)} | ${line.replace(/^\[[^\]]+\]\s*/, "")}`);
  };
  eachLine(child.stdout, onLine);
  eachLine(child.stderr, onLine);
  return c;
}

async function startCoroners(coroners: string[], sexton: string, quorum: QuorumJson): Promise<Coroner[]> {
  const hasKey = (a: string) => existsSync(join(homedir(), ".near-credentials", "testnet", `${a}.json`));
  const mine = opt("coroners")?.split(",") ?? coroners.filter((a) => a !== sexton && hasKey(a));
  const strangers = mine.filter((a) => !coroners.includes(a));
  if (strangers.length > 0) throw new Error(`Not coroners of ${CONTRACT}: ${strangers.join(", ")}.`);
  if (mine.length + 1 < quorum.min_coroners) {
    throw new Error(`The quorum needs ${quorum.min_coroners} coroners, and only the Sexton and ${mine.length} more have keys here (${mine.join(", ") || "none"}).`);
  }
  const running = mine.map((a, i) => startCoroner(a, CORONER_RPCS[i % CORONER_RPCS.length]));
  log(`started ${running.map((c, i) => `${short(c.account)} on ${new URL(CORONER_RPCS[i % CORONER_RPCS.length]).host}`).join(", ")}`);
  const deadline = Date.now() + 120_000;
  while (running.some((c) => !c.ready)) {
    const dead = running.find((c) => c.child.exitCode !== null);
    if (dead) throw new Error(`coroner ${dead.account} exited:\n${dead.tail.join("\n")}`);
    if (Date.now() > deadline) throw new Error(`coroners not ready after 2 minutes: ${running.filter((c) => !c.ready).map((c) => c.account).join(", ")}`);
    await sleep(1_000);
  }
  return running;
}

// ---------------------------------------------------------------------- run

function wallet(name: string): Keypair {
  const path = `.e2e-${name}.json`;
  if (existsSync(path)) return Keypair.fromSecretKey(bs58.decode((JSON.parse(readFileSync(path, "utf8")) as { secret: string }).secret));
  const k = Keypair.generate();
  writeFileSync(path, JSON.stringify({ secret: bs58.encode(k.secretKey) }));
  return k;
}

type Handler = { POST: (req: Request) => Promise<Response> };

const transitionOf = (a: PlotStateJson | undefined, b: PlotStateJson) =>
  b.kind === "RISEN"
    ? "Risen"
    : b.false_dawns > (a?.false_dawns ?? 0)
      ? "FalseDawn"
      : b.kind === "STIRRING"
        ? a?.kind === "STIRRING"
          ? b.count > a.count
            ? "StillStirring"
            : "no new observation"
          : "BeganStirring"
        : "no new observation";

async function run(coroners: Coroner[]) {
  const near = await import("../src/core/near");
  const { TEST_BAGS } = await import("../src/core/testnet");
  const { sextonSolana } = await import("../src/server/sexton");
  const { solanaRpcUrl } = await import("../src/server/providers");
  const routes: Record<string, () => Promise<unknown>> = {
    faucet: () => import("../src/app/api/faucet/route"),
    "bury/prepare": () => import("../src/app/api/bury/prepare/route"),
    "bury/submit": () => import("../src/app/api/bury/submit/route"),
    "bury/confirm": () => import("../src/app/api/bury/confirm/route"),
    seance: () => import("../src/app/api/seance/route"),
    raise: () => import("../src/app/api/raise/route"),
    "bones/claim": () => import("../src/app/api/bones/claim/route"),
  };
  /** The Sexton's side: the app's own route handler, called in this process. */
  async function route<T>(path: string, body: unknown): Promise<T> {
    const { POST } = (await routes[path]()) as Handler;
    const res = await POST(new Request(`http://localhost/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(`${path} → ${res.status}: ${json.error ?? "failed"}`);
    return json;
  }

  // Preflight: a v2 contract on testnet, the Sexton one of its coroners, enough devnet SOL.
  const quorum = await near.nearView<QuorumJson>("get_quorum").catch(() => null);
  if (!quorum) throw new Error(`${CONTRACT} does not answer get_quorum, so it is not a v2 contract.`);
  const all = await near.nearView<string[]>("get_coroners");
  const sexton = process.env.SEXTON_NEAR_ACCOUNT;
  if (!sexton || !process.env.SEXTON_SOLANA_SECRET) throw new Error("The Sexton's settings are missing: run with --env-file=.env.local.");
  if (!all.includes(sexton)) throw new Error(`${sexton} is not a coroner of ${CONTRACT}.`);
  const conn = new Connection(solanaRpcUrl("sol-devnet"), "confirmed");
  const payer = sextonSolana().publicKey;
  const sol = (await conn.getBalance(payer)) / 1e9;
  log(`${CONTRACT}: quorum ${quorum.min_coroners} of ${all.length}; the Sexton has ${sol} devnet SOL`);
  if (sol < 0.1) throw new Error(`The Sexton has ${sol} devnet SOL. Top up ${payer.toBase58()} at faucet.solana.com first.`);

  // The coins: a holder that may already rest, and a fresh one to raise.
  const bags = TEST_BAGS.filter((b) => b.chain === "sol-devnet");
  const bag = (symbol: string) => {
    const b = bags.find((x) => x.symbol === symbol.toUpperCase());
    if (!b) throw new Error(`No Solana test coin ${symbol}: one of ${bags.map((x) => x.symbol).join(", ")}.`);
    return b;
  };
  const plotOf = (b: TestBag) => near.registry.plot(near.plotId("sol-devnet", b.address));
  const hold = bag(opt("hold") ?? "COPIUM");
  let rise: TestBag | undefined = opt("rise") ? bag(opt("rise")!) : undefined;
  for (const b of bags) {
    if (rise) break;
    if (b.symbol !== hold.symbol && !(await plotOf(b))) rise = b;
  }
  if (!rise) throw new Error(`Every Solana test coin has a plot on ${CONTRACT}. Add one to src/core/testnet.ts and run scripts/create-test-bags.ts sol.`);
  if (rise.symbol === hold.symbol) throw new Error("--rise and --hold must be different coins.");
  for (const b of [hold, rise]) {
    const kind = (await plotOf(b))?.state.kind;
    if (kind && kind !== "RESTING") throw new Error(`$${b.symbol}'s plot is ${kind}, so it takes no burials. Pick another coin.`);
  }
  log(`holder coin $${hold.symbol}, rising coin $${rise.symbol}`);

  const user = wallet(opt("user") ?? "v2");
  const owner = user.publicKey.toBase58();
  log(`test wallet ${owner}`);
  const balance = async (mint: string, commitment: "confirmed" | "finalized" = "confirmed") => {
    const ata = getAssociatedTokenAddressSync(new PublicKey(mint), user.publicKey);
    const b = await conn.getTokenAccountBalance(ata, commitment).catch(() => null);
    return b ? BigInt(b.value.amount) : 0n;
  };
  async function finalized(sigs: string[]) {
    const real = present(sigs);
    for (let i = 0; i < 60 && real.length > 0; i++) {
      const st = await conn.getSignatureStatuses(real, { searchTransactionHistory: true });
      const bad = st.value.find((v) => v?.err);
      if (bad) throw new Error(`a payout failed on Solana: ${JSON.stringify(bad.err)}`);
      if (st.value.every((v) => v?.confirmationStatus === "finalized")) return;
      await sleep(2_000);
    }
    if (real.length > 0) throw new Error(`not finalized after 2 minutes: ${real.join(", ")}`);
  }

  // 1. Faucet: one helping of every test coin the wallet holds none of.
  if ((await balance(hold.address)) === 0n || (await balance(rise.address)) === 0n) {
    const f = await route<{ sent: { symbol: string; tx: string }[] }>("faucet", { sol: owner });
    log(`faucet: ${f.sent.map((s) => s.symbol).join(", ")}`);
    record("faucet", [], [...new Set(f.sent.map((s) => s.tx))]);
    for (let i = 0; i < 20 && ((await balance(hold.address)) === 0n || (await balance(rise.address)) === 0n); i++) await sleep(2_000);
  }

  // 2. Burials. The Sexton prepares and reports its appraisal; the coroners appraise the deposit themselves.
  async function bury(b: TestBag): Promise<GraveJson> {
    const amount = await balance(b.address);
    if (amount === 0n) throw new Error(`The test wallet holds no ${b.symbol}.`);
    const p = await route<{ solanaTx: string; nonce: number; path: string; graveAddress: string; amount: string; opensPlot: boolean }>("bury/prepare", {
      chain: "sol-devnet",
      token: b.address,
      owner,
      amount: amount.toString(),
    });
    log(`bury $${b.symbol}: ${p.amount} at grave address ${p.graveAddress}${p.opensPlot ? ", opens the plot" : ""}`);
    const tx = Transaction.from(Buffer.from(p.solanaTx, "base64"));
    tx.partialSign(user);
    const { signature } = await route<{ signature: string }>("bury/submit", { chain: "sol-devnet", tx: tx.serialize({ requireAllSignatures: true }).toString("base64") });
    log(`  deposit ${signature}`);
    const sextonTxs: string[] = [];
    const deadline = Date.now() + 6 * 60_000;
    while (Date.now() < deadline) {
      const r = await route<{ stage: string; detail?: string; reason?: string; graveId?: number; nearTx?: string }>("bury/confirm", {
        chain: "sol-devnet",
        token: b.address,
        owner,
        nonce: p.nonce,
        amount: p.amount,
        tx: signature,
        epitaph: EPITAPH,
      }).catch((e: Error) => ({ stage: "retrying", detail: e.message }) as { stage: string; detail?: string; reason?: string; graveId?: number; nearTx?: string });
      log(`  confirm: ${r.stage} ${r.detail ?? r.reason ?? ""}`);
      if (r.nearTx && !sextonTxs.includes(r.nearTx)) sextonTxs.push(r.nearTx);
      if (r.stage === "buried" && r.graveId != null) {
        const appraisals = acts.filter((a) => a.kind === "appraise" && a.target === p.path).map((a) => a.hash);
        record(`bury $${b.symbol} as grave ${r.graveId}`, [...appraisals, ...sextonTxs], [signature]);
        const g = await near.registry.grave(r.graveId);
        if (!g) throw new Error(`grave ${r.graveId} is not on ${CONTRACT}`);
        log(`  grave ${g.id}: ${g.amount} raw, tithe ${g.tithe}, weight $${Number(g.weight_usd_e6) / 1e6}`);
        return g;
      }
      if (r.stage === "failed") throw new Error(`The burial of ${b.symbol} failed: ${r.reason}`);
      await sleep(r.stage === "finalizing" ? 5_000 : 4_000);
    }
    throw new Error(`$${b.symbol}'s burial wasn't confirmed in 6 minutes. Are the coroners appraising? (deposit ${signature}, path ${p.path})`);
  }
  const holdGrave = await bury(hold);
  const holder = near.graveAccountId(holdGrave.id);
  const holderBones = await near.registry.bonesBalance(holder);
  check(BigInt(holderBones) > 0n, `the holder grave ${holdGrave.id} holds ${holderBones} $BONES`);
  const riseGrave = await bury(rise);
  const plotId = riseGrave.plot_id;

  // 3. Séance rounds, spaced inside the plot's maximum gap, until it rises.
  const terms = (await near.registry.plot(plotId))!.terms;
  const period = Math.min(125, Number(terms.max_gap_secs) - 55) * 1000;
  if (period < 60_000) throw new Error(`${plotId} allows only ${terms.max_gap_secs} s between observations: too tight to run here.`);
  const rounds = Number(opt("rounds") ?? 10);
  let eventId: number | undefined;
  for (let i = 1; i <= rounds && eventId === undefined; i++) {
    const started = Date.now();
    const before = (await near.registry.plot(plotId))!;
    type Seance = { transition?: string; nearTx?: string; skipped?: string; waitSeconds?: number; error?: string };
    let r: Seance = {};
    for (let k = 0; k < 6; k++) {
      r = await route<Seance>("seance", { plotId, mode: "revive" }).catch((e: Error) => ({ error: e.message }));
      if (r.waitSeconds) await sleep(r.waitSeconds * 1000 + 1_000);
      else if (!r.error || Date.now() - started > 45_000) break;
      else {
        log(`  séance failed (${r.error}), retrying`);
        await sleep(8_000);
      }
    }
    log(`round ${i}: the Sexton reported ${r.nearTx ?? ""} (${r.transition ?? r.error ?? r.skipped ?? "?"})`);
    // The other coroners complete the round. Wait for the plot to take the observation.
    let after = (await near.registry.plot(plotId))!;
    while (after.observations === before.observations && Date.now() - started < 80_000) {
      await sleep(5_000);
      after = (await near.registry.plot(plotId))!;
    }
    const transition = transitionOf(before.state, after.state);
    const completer = () => acts.find((a) => a.target === plotId && a.at >= started && a.outcome.startsWith("quorum met"));
    // The plot shows the observation before the completing coroner's RPC answers it, and that
    // coroner prints only then: wait for its line, or the runners are stopped before it comes.
    let completed = completer();
    for (let w = 0; !completed && after.observations !== before.observations && w < 20; w++) {
      await sleep(1_000);
      completed = completer();
    }
    log(`round ${i}: ${transition}${completed ? `, completed by ${short(completed.coroner)} ${completed.hash ?? ""}` : ""}; ${JSON.stringify(after.state)}`);
    if (transition === "no new observation") log("  the quorum didn't complete this round: see the coroner lines above");
    record(`séance ${i}: ${transition}`, [r.nearTx, completed?.hash]);
    if (after.state.kind === "RISEN") eventId = after.state.event_id;
    else {
      const wait = period - (Date.now() - started);
      if (wait > 0) await sleep(wait);
    }
  }
  if (eventId === undefined) throw new Error(`${plotId} did not rise in ${rounds} rounds.`);
  log(`$${rise.symbol} RISEN: event ${eventId}`);
  for (const c of coroners) c.child.kill();

  // 4. The rising: the risen plot's $BONES burned, the tithe split into the pool and upkeep.
  const risen = (await near.registry.plot(plotId))!;
  const ev = (await near.registry.events()).find((e) => e.id === eventId);
  if (!ev) throw new Error(`event ${eventId} is not on ${CONTRACT}`);
  log(`event ${eventId}: tithe ${risen.total_tithe} → pool ${ev.pool_amount} + upkeep ${ev.upkeep_amount}, pool weight ${ev.pool_weight_usd_e6}`);
  check(BigInt(ev.pool_amount) + BigInt(ev.upkeep_amount) === BigInt(risen.total_tithe), "the tithe splits exactly into the ossuary pool and upkeep");
  check((await near.registry.bonesBalance(near.graveAccountId(riseGrave.id))) === "0", `the risen grave ${riseGrave.id}'s $BONES were burned`);

  // 5. Raise every grave of the risen plot; this wallet's are paid their bag less the tithe.
  const ours = (g: GraveJson) => (g.payout_to ?? g.origin_owner) === owner;
  const beforeRaise = await balance(rise.address, "finalized");
  let owed = 0n;
  for (const g of await near.registry.gravesByPlot(plotId)) {
    if (g.raised) continue;
    const r = await route<{ txs: string[]; nearTx?: string; payout: { recipient: string; amounts: string[] } | null }>("raise", { graveId: g.id });
    log(`raise grave ${g.id}: ${r.payout?.amounts.join(" + ")} to ${r.payout?.recipient} and the ossuary; near ${r.nearTx}, solana ${present(r.txs).join(", ")}`);
    record(`raise grave ${g.id}`, [r.nearTx], r.txs);
    await finalized(r.txs);
    if (ours(g)) owed += BigInt(g.amount) - BigInt(g.tithe);
  }
  const raised = (await balance(rise.address, "finalized")) - beforeRaise;
  check(raised === owed, `the raises paid this wallet ${raised} raw $${rise.symbol} (owed ${owed})`);
  check((await near.registry.gravesByPlot(plotId)).every((g) => g.raised), `every $${rise.symbol} grave is raised`);

  // 6. The holder grave claims its $BONES share of the pool.
  const share = await near.registry.bonesShare(eventId, holder);
  log(`$BONES share of event ${eventId} for ${holder}: held ${share?.balance_at_rising} of ${share?.supply_at_rising} → ${share?.amount}`);
  if (!share?.eligible || !share.amount) throw new Error(`${holder} has nothing to claim: ${share?.reason ?? "no share"}`);
  const beforeClaim = await balance(rise.address, "finalized");
  const c = await route<{ txs: string[]; nearTx?: string }>("bones/claim", { eventId, holder });
  log(`claim: near ${c.nearTx}, solana ${present(c.txs).join(", ")}`);
  record(`claim_bones event ${eventId} for grave ${holdGrave.id}`, [c.nearTx], c.txs);
  await finalized(c.txs);
  const claimed = (await balance(rise.address, "finalized")) - beforeClaim;
  check(claimed === BigInt(share.amount), `the claim paid this wallet ${claimed} raw $${rise.symbol} (share ${share.amount})`);
  check((await near.registry.bonesShare(eventId, holder))?.claimed === true, "the share reads as claimed");
  check((await near.registry.bonesBalance(holder)) === holderBones, `the holder grave ${holdGrave.id} kept its $BONES`);
}

async function main() {
  if (!CONTRACT.endsWith(".testnet")) throw new Error("e2e-v2 runs on NEAR testnet only.");
  if (!existsSync("scripts/coroner.ts")) throw new Error("Run it from web/.");
  if (!process.env.SEXTON_NEAR_ACCOUNT || !process.env.SEXTON_SOLANA_SECRET) throw new Error("The Sexton's settings are missing: run with --env-file=.env.local.");
  // Every module of the app reads these when it loads.
  process.env.NEXT_PUBLIC_CONTRACT_ID = CONTRACT;
  process.env.NEXT_PUBLIC_NETWORK = "testnet";
  const { nearView } = await import("../src/core/near");

  let coroners: Coroner[] = [];
  process.on("exit", () => coroners.forEach((c) => c.child.kill()));
  if (!argv.includes("--no-coroners")) {
    const [all, quorum] = await Promise.all([nearView<string[]>("get_coroners"), nearView<QuorumJson>("get_quorum")]);
    coroners = await startCoroners(all, process.env.SEXTON_NEAR_ACCOUNT ?? "", quorum);
  }
  try {
    await run(coroners);
  } finally {
    coroners.forEach((c) => c.child.kill());
    console.log("\nTransactions:");
    for (const s of steps) console.log(`  ${s.step.padEnd(34)} near ${s.near.join(" ") || "-"}${s.solana.length ? `  solana ${s.solana.join(" ")}` : ""}`);
    const out = opt("out");
    if (out) writeFileSync(out, JSON.stringify({ contract: CONTRACT, at: new Date(t0).toISOString(), steps, failures }, null, 2) + "\n");
  }
  if (failures.length > 0) throw new Error(`${failures.length} check(s) failed:\n  ${failures.join("\n  ")}`);
  log("E2E PASSED");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("E2E FAILED:", e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
