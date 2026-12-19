/**
 * The judge desk for v2: what "Since the hackathon" in the README says about
 * necropolis-v2.testnet, re-checked from public RPCs the way v1's claims are.
 *
 * v2 isn't locked and isn't what necropolis.wtf runs, so its checks are
 * scored apart from v1's. Like v1's desk, nothing here asks our server
 * anything: it reads NEAR, a NEAR archival node and Solana devnet directly, and
 * re-derives MPC addresses offline.
 */
import { CHAINS, type ChainId } from "./chains";
import { deriveAddress } from "./derivation";
import { NEAR_RPC, NETWORK, nearAccountUrl, nearTxUrl, ossuaryPath, type BonesLogJson, type BonesRulesJson, type ContractChain, type SignedPayoutJson, type U128 } from "./near";
import { EVM_RPC, NEAR_ARCHIVAL_RPC, SOLANA_RPC, check, jsonRpc, type Check } from "./verify";
import recorded from "../../testnet-v2-risings.json";

export const V2_CONTRACT_ID = process.env.NEXT_PUBLIC_V2_CONTRACT_ID ?? "necropolis-v2.testnet";

/** What the README claims about v2's quorum. A change on chain fails the check until the README changes too. */
export const V2_CLAIMED_QUORUM = { coroners: 4, required: 3, windowSecs: 90 };

/** v2 also buries NEAR coins (NEP-141), on the `near` chain. */
type V2Chain = ContractChain | "near";

interface V2Grave {
  id: number;
  plot_id: string;
  chain: V2Chain;
  token: string;
  path: string;
  grave_address: string;
  amount: U128;
  tithe: U128;
  deposit_tx: string;
  proof_hash: string;
  raised: boolean;
}

interface V2Plot {
  id: string;
  chain: V2Chain;
  token: string;
  symbol: string;
  decimals: number;
  state: { kind: string; event_id?: number };
}

interface V2Event {
  id: number;
  plot_id: string;
  symbol: string;
}

interface V2PoolBinding {
  pool: string;
  venue?: string;
}

interface V2MarketReading {
  proof_hash: string;
}

export interface RisingRecord {
  event_id: number;
  symbol: string;
  tx: string;
  sender: string;
}

/** A NEAR transaction as `tx` returns it, as far as the desk reads it. */
export interface TxOutcome {
  receipts_outcome: { outcome: { executor_id: string; logs: string[]; status: Record<string, unknown> } }[];
}

// ---------------------------------------------------------------- reading a rising's transaction

/** The `necropolis` events a contract logged in one transaction, in order. Failed receipts don't count. */
export function contractEvents(tx: TxOutcome, contract: string): { event: string; data: Record<string, unknown> }[] {
  const out: { event: string; data: Record<string, unknown> }[] = [];
  for (const { outcome } of tx.receipts_outcome) {
    if (outcome.executor_id !== contract || "Failure" in outcome.status) continue;
    for (const log of outcome.logs) {
      if (!log.startsWith("EVENT_JSON:")) continue;
      let e: { standard?: unknown; event?: unknown; data?: unknown };
      try {
        e = JSON.parse(log.slice("EVENT_JSON:".length));
      } catch {
        continue;
      }
      if (e.standard !== "necropolis" || typeof e.event !== "string" || !Array.isArray(e.data)) continue;
      for (const d of e.data) if (d && typeof d === "object") out.push({ event: e.event, data: d as Record<string, unknown> });
    }
  }
  return out;
}

/** What one rising transaction shows: which coroners agreed, whether it raised this event, and NEAR MPC's market read if there was one. */
export function readRising(tx: TxOutcome, contract: string, plotId: string, eventId: number) {
  const events = contractEvents(tx, contract).filter((e) => e.data.plot_id === plotId);
  const agreed = events.find((e) => e.event === "vitals_agreed")?.data.coroners;
  const market = events.find((e) => e.event === "market_verified");
  const coroners = Array.isArray(agreed) ? [...new Set(agreed.filter((c): c is string => typeof c === "string"))] : [];
  return {
    risen: events.some((e) => e.event === "risen" && e.data.event_id === eventId),
    coroners,
    proofHash: typeof market?.data.proof_hash === "string" ? market.data.proof_hash : null,
  };
}

// ---------------------------------------------------------------- polite RPC

/**
 * At most `n` calls in flight, starting at least `gapMs` apart. The desk runs
 * from a visitor's browser right after v1's checks, and the public RPCs
 * rate-limit by IP.
 */
export function limiter(n: number, gapMs = 0) {
  let active = 0;
  let nextStart = 0;
  const waiting: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (active < n) active++;
    else await new Promise<void>((r) => waiting.push(r)); // a finishing call hands its slot over
    try {
      if (gapMs > 0) {
        const now = Date.now();
        const at = Math.max(now, nextStart);
        nextStart = at + gapMs;
        if (at > now) await new Promise((r) => setTimeout(r, at - now));
      }
      return await f();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * A refusal worth retrying elsewhere or later. FastNEAR's 429 replies carry no
 * CORS header, so in a browser a rate limit surfaces as a failed fetch
 * ("Failed to fetch" in Chrome, "NetworkError…" in Firefox, "Load failed" in Safari).
 */
const RATE_LIMITED = /429|rate limit|failed to fetch|networkerror|load failed/i;

/** Retry a call the RPC refused for rate limits, backing off (about 30 s in all); any other error is final. */
export async function retrying<T>(f: () => Promise<T>, tries = 6, baseMs = 1000): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= tries - 1 || !RATE_LIMITED.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i));
    }
  }
}

/**
 * Two public NEAR RPCs, taken in turn. v1's checks have just used the app's
 * own (FastNEAR), whose free tier refuses after a few dozen calls a minute
 * from one address; dRPC carries the other half. Neither is ours.
 */
export const V2_NEAR_RPCS = [...new Set([NEAR_RPC, process.env.NEXT_PUBLIC_NEAR_RPC_ALT ?? (NETWORK === "mainnet" ? "https://near.drpc.org" : "https://near-testnet.drpc.org")])];

/** Try each url in turn from `start`, moving on only when one rate-limits the call. */
export async function failover<T>(urls: string[], start: number, call: (url: string) => Promise<T>): Promise<T> {
  let last: Error | undefined;
  for (let k = 0; k < urls.length; k++) {
    try {
      return await call(urls[(start + k) % urls.length]);
    } catch (e) {
      last = e as Error;
      if (!RATE_LIMITED.test(last.message)) throw last;
    }
  }
  throw last ?? new Error("no RPC to call");
}

/** One NEAR RPC query at `url`, keeping the error's cause (UNKNOWN_ACCOUNT, …) so a missing account isn't mistaken for a refused call. */
async function queryAt<T>(url: string, params: Record<string, unknown>): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "verify-v2", method: "query", params: { finality: "final", ...params } }),
  });
  if (res.status === 429) throw new Error("RPC rate limit (HTTP 429)");
  const j = (await res.json()) as { result?: T; error?: { code?: number; message?: string; data?: string; cause?: { name?: string } } };
  if (j.error) throw new Error([j.error.code === -429 ? "429" : null, j.error.cause?.name, j.error.message].filter(Boolean).join(": ") || "RPC error");
  return j.result as T;
}

const gate = limiter(3, 200);
let turn = 0;
const nearQuery = <T>(params: Record<string, unknown>) => gate(() => retrying(() => failover(V2_NEAR_RPCS, turn++, (url) => queryAt<T>(url, params))));
const rpc = <T>(url: string, method: string, params: unknown) => gate(() => retrying(() => jsonRpc<T>(url, method, params)));

function decode(bytes: number[]): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("utf8");
  return new TextDecoder().decode(Uint8Array.from(bytes));
}
function encode(s: string): string {
  if (typeof Buffer !== "undefined") return Buffer.from(s, "utf8").toString("base64");
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)));
}

/** A contract view, like `nearView`, but over both RPCs. */
async function view<T>(method: string, args: Record<string, unknown> = {}, contract = V2_CONTRACT_ID): Promise<T> {
  const r = await nearQuery<{ result?: number[]; error?: string }>({ request_type: "call_function", account_id: contract, method_name: method, args_base64: encode(JSON.stringify(args)) });
  if (r.error) throw new Error(r.error);
  return JSON.parse(decode(r.result ?? [])) as T;
}

// ---------------------------------------------------------------- helpers

const HASH = /^[0-9a-f]{64}$/;
const VENUE: Record<string, string> = { RaydiumCpmm: "Raydium CPMM", RaydiumAmmV4: "Raydium AMM v4", PumpSwap: "PumpSwap", PumpCurve: "pump.fun curve" };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Solana addresses are case-sensitive base58; EVM addresses compare without their checksum case. */
export function sameAddress(family: "solana" | "evm", a: string, b: string): boolean {
  return family === "evm" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
/** A family whose addresses are MPC-derived; a NEAR coin's grave is the contract itself. */
const isDerived = (family: string | undefined): family is "solana" | "evm" => family === "solana" || family === "evm";
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const short = (account: string) => account.replace(/\.testnet$/, "");

/** A token amount in whole units, for people. */
export function units(raw: string | bigint, decimals: number): string {
  const v = BigInt(raw);
  const scale = 10n ** BigInt(decimals);
  const whole = v / scale;
  const cents = ((v % scale) * 100n) / scale;
  return `${whole.toLocaleString("en-US")}${cents ? `.${cents.toString().padStart(2, "0").replace(/0$/, "")}` : ""}`;
}

/** The 80/20 split the contract must pay on a raise: owner, then ossuary. */
export function raiseSplitHolds(amount: string, tithe: string, amounts: string[], titheBps: number): boolean {
  if (amounts.length !== 2) return false;
  const a = BigInt(amount);
  const t = BigInt(tithe);
  return t === (a * BigInt(titheBps)) / 10_000n && BigInt(amounts[0]) === a - t && BigInt(amounts[1]) === t;
}

async function allGraves(): Promise<V2Grave[]> {
  const out: V2Grave[] = [];
  for (let from = 0; ; from += 50) {
    const page = await view<V2Grave[]>("get_graves", { from_index: from, limit: 50, newest_first: false });
    out.push(...page);
    if (page.length < 50) return out;
  }
}

// ---------------------------------------------------------------- the checks

export async function runV2Checks(): Promise<Check[]> {
  const V2 = V2_CONTRACT_ID;
  const [graves, plots, events, coroners, quorum] = await Promise.all([
    allGraves(),
    view<V2Plot[]>("get_plots", { from_index: 0, limit: 100 }),
    view<V2Event[]>("get_events"),
    view<string[]>("get_coroners"),
    view<{ min_coroners: number; max_report_age_secs: number }>("get_quorum"),
  ]);
  const plotById = new Map(plots.map((p) => [p.id, p]));
  const symbol = (plotId: string) => `$${plotById.get(plotId)?.symbol ?? plotId}`;

  // Each recorded rising is read once, then shared by the two checks that use it.
  const records = new Map(((recorded as { risings: RisingRecord[] }).risings ?? []).map((r) => [r.event_id, r]));
  const risingTx = new Map<number, Promise<TxOutcome>>();
  const readTx = (r: RisingRecord) => {
    if (!risingTx.has(r.event_id))
      // Old transactions live only on archival nodes; FastNEAR's is the one public testnet archive left.
      risingTx.set(r.event_id, rpc<TxOutcome>(NEAR_ARCHIVAL_RPC, "tx", { tx_hash: r.tx, sender_account_id: r.sender, wait_until: "NONE" }));
    return risingTx.get(r.event_id)!;
  };

  /** Graves whose coin sits on another chain, in a vault only NEAR MPC can sign for. */
  const foreign = graves.filter((g) => g.chain !== "near").map((g) => ({ g, family: CHAINS[g.chain as ChainId]?.family }));
  const bonesRules = view<BonesRulesJson>("get_bones_rules");
  bonesRules.catch(() => undefined); // each check that awaits it reports its own failure
  const bonesLog = async () => {
    const out: BonesLogJson[] = [];
    for (let from = 0; ; from += 100) {
      const page = await view<BonesLogJson[]>("get_bones_log", { from_index: String(from), limit: 100 });
      out.push(...page);
      if (page.length < 100) return out;
    }
  };
  const solana = foreign.filter((x) => x.family === "solana").map((x) => x.g);
  const evm = foreign.filter((x) => x.family === "evm").map((x) => x.g);
  const nearCoin = graves.filter((g) => g.chain === "near");

  return Promise.all([
    check(
      "v2-quorum",
      `Readings and appraisals count only when ${V2_CLAIMED_QUORUM.required} of the ${V2_CLAIMED_QUORUM.coroners} coroners agree within ${V2_CLAIMED_QUORUM.windowSecs} seconds`,
      `${V2}.get_coroners(), get_quorum()`,
      async () => {
        const ok =
          coroners.length === V2_CLAIMED_QUORUM.coroners &&
          new Set(coroners).size === coroners.length &&
          quorum.min_coroners === V2_CLAIMED_QUORUM.required &&
          quorum.max_report_age_secs === V2_CLAIMED_QUORUM.windowSecs;
        return {
          status: ok ? "pass" : "fail",
          detail: `${plural(coroners.length, "coroner")} (${list(coroners.map(short))}), ${quorum.min_coroners} required within ${quorum.max_report_age_secs} s.${
            ok ? " The contract takes the median of each field, so one lying coroner can't set any number on its own, and the rite still runs with one offline." : ""
          }`,
          link: { label: V2, href: nearAccountUrl(V2) },
        };
      },
    ),
    check(
      "v2-risings",
      `Every rising was agreed by at least ${quorum.min_coroners} different coroners, in the transaction where it rose`,
      "NEAR tx(hash, sender) on an archival node: vitals_agreed names the coroners, then risen names the event",
      async () => {
        const rows = await Promise.all(
          events.map(async (e) => {
            const rec = records.get(e.id);
            if (!rec) return { e, rec, ok: null as boolean | null, by: [] as string[] };
            const r = readRising(await readTx(rec), V2, e.plot_id, e.id);
            return { e, rec, ok: r.risen && r.coroners.length >= quorum.min_coroners && r.coroners.every((c) => coroners.includes(c)), by: r.coroners };
          }),
        );
        const bad = rows.filter((x) => x.ok === false);
        const unlisted = rows.filter((x) => x.ok === null);
        const checked = rows.filter((x) => x.ok === true);
        if (events.length === 0) return { status: "note", detail: "No plot has risen on v2 yet." };
        const first = rows.find((x) => x.rec)?.rec;
        return {
          status: bad.length > 0 ? "fail" : unlisted.length > 0 ? "note" : "pass",
          detail: [
            checked.length > 0 && `${plural(checked.length, "rising")} (${list(checked.map((x) => symbol(x.e.plot_id)))}): each transaction logs ${quorum.min_coroners} or more registered coroners agreeing, then the rising.`,
            bad.length > 0 && `Not shown by its transaction: ${bad.map((x) => `event ${x.e.id} (${symbol(x.e.plot_id)})`).join(", ")}.`,
            unlisted.length > 0 && `Not yet in testnet-v2-risings.json, so not checked: ${unlisted.map((x) => `event ${x.e.id} (${symbol(x.e.plot_id)})`).join(", ")}.`,
          ]
            .filter(Boolean)
            .join(" "),
          link: first ? { label: `The ${first.symbol} rising`, href: nearTxUrl(first.tx) } : undefined,
        };
      },
    ),
    check(
      "v2-markets",
      "A plot bound to a pool rose only on NEAR MPC's own read of that pool",
      "get_pool_binding(plot) and get_market_reading(plot); the rising's tx logs market_verified with the same proof hash",
      async () => {
        const risen = plots.filter((p) => p.state.kind === "RISEN");
        const rows = await Promise.all(
          risen.map(async (p) => {
            const b = await view<V2PoolBinding | null>("get_pool_binding", { plot_id: p.id });
            if (!b) return { p, b, ok: null as boolean | null };
            const reading = await view<V2MarketReading | null>("get_market_reading", { plot_id: p.id });
            const rec = p.state.event_id !== undefined ? records.get(p.state.event_id) : undefined;
            const proof = rec ? readRising(await readTx(rec), V2, p.id, rec.event_id).proofHash : null;
            return { p, b, ok: Boolean(reading && HASH.test(reading.proof_hash) && proof === reading.proof_hash) };
          }),
        );
        const bound = rows.filter((x) => x.ok !== null);
        const bad = bound.filter((x) => !x.ok);
        const unbound = rows.filter((x) => x.ok === null);
        const parts = [
          bound.length > 0 &&
            `${list(bound.map((x) => `$${x.p.symbol}`))}: ${
              bad.length === 0
                ? `the rising carries NEAR MPC's read of the bound pool (${list([...new Set(bound.map((x) => VENUE[x.b?.venue ?? ""] ?? x.b?.venue ?? "pool"))])}), with the plot's stored proof hash`
                : `no matching MPC read for ${list(bad.map((x) => `$${x.p.symbol}`))}`
            }.`,
          unbound.length > 0 &&
            `${list(unbound.map((x) => `$${x.p.symbol}`))} had no pool bound and rose on the quorum's own readings, which v2 allows for a plot with no bound pool.`,
        ];
        return {
          status: bound.length > 0 && bad.length === 0 ? "pass" : "fail",
          detail: risen.length === 0 ? "No plot has risen on v2 yet." : parts.filter(Boolean).join(" "),
        };
      },
    ),
    check(
      "v2-vaults",
      "Every Solana grave's vault is an address only v2 can sign for, through NEAR MPC; NEAR coins are held by the contract itself",
      "Re-derive each grave_address offline from (necropolis-v2, path) and the MPC root key; a NEAR-coin grave's address is the contract",
      async () => {
        const bad = [
          ...foreign.filter(({ g, family }) => !isDerived(family) || !sameAddress(family, deriveAddress(family, NETWORK, V2, g.path), g.grave_address)).map((x) => x.g),
          ...nearCoin.filter((g) => g.grave_address !== V2),
        ];
        const counts = [
          solana.length > 0 && plural(solana.length, "Solana grave"),
          evm.length > 0 && plural(evm.length, "Base grave"),
        ].filter(Boolean);
        return {
          status: bad.length === 0 && graves.length > 0 ? "pass" : "fail",
          detail:
            bad.length === 0
              ? `${counts.join(" and ") || "No foreign graves"}, every address re-derived; ${plural(nearCoin.length, "NEAR-coin grave")}, each held by ${V2}.`
              : `Mismatch on graves ${bad.map((g) => g.id).join(", ")}.`,
          link: { label: "Re-derive one yourself", href: "/proof" },
        };
      },
    ),
    check("v2-ossuary", "v2's ossuaries are MPC addresses too, derived from fixed paths", "get_ossuary(chain) vs. offline derivation of ossuary/v1/<chain> for necropolis-v2", async () => {
      const chains: ContractChain[] = ["sol-devnet", "base-sepolia"];
      const rows = await Promise.all(chains.map(async (c) => ({ c, stored: await view<string | null>("get_ossuary", { chain: c }) })));
      const set = rows.filter((r) => r.stored);
      const bad = set.filter((r) => {
        const family = CHAINS[r.c].family;
        return !isDerived(family) || !sameAddress(family, deriveAddress(family, NETWORK, V2, ossuaryPath(r.c)), r.stored!);
      });
      return {
        status: set.length > 0 && bad.length === 0 ? "pass" : "fail",
        detail: `${set.map((r) => r.c).join(", ")}: ${bad.length === 0 ? "all match" : `mismatch on ${bad.map((r) => r.c).join(", ")}`}.`,
      };
    }),
    check(
      "v2-deposits",
      "Every burial from another chain is a real transaction there, verified by NEAR MPC, and every NEAR coin still buried is in the contract's balance",
      "Solana getSignatureStatuses / EVM eth_getTransactionReceipt for each deposit_tx, plus its MPC proof_hash; ft_balance_of(necropolis-v2) on each NEAR coin vs. what its unraised graves hold",
      async () => {
        const missing: number[] = [];
        const bySolChain = new Map<string, V2Grave[]>();
        for (const g of solana) bySolChain.set(g.chain, [...(bySolChain.get(g.chain) ?? []), g]);
        for (const [chain, gs] of bySolChain) {
          for (let i = 0; i < gs.length; i += 100) {
            const batch = gs.slice(i, i + 100);
            const r = await rpc<{ value: ({ err: unknown } | null)[] }>(SOLANA_RPC[chain as ChainId]!, "getSignatureStatuses", [batch.map((g) => g.deposit_tx), { searchTransactionHistory: true }]);
            r.value.forEach((s, j) => {
              if (!s || s.err) missing.push(batch[j].id);
            });
          }
        }
        for (const g of evm) {
          const rc = await rpc<{ status: string } | null>(EVM_RPC[g.chain as ChainId]!, "eth_getTransactionReceipt", [g.deposit_tx]);
          if (!rc || rc.status !== "0x1") missing.push(g.id);
        }
        const unproven = [...solana, ...evm].filter((g) => !HASH.test(g.proof_hash)).map((g) => g.id);
        const coins = [...new Set(nearCoin.map((g) => g.plot_id))];
        const held = await Promise.all(
          coins.map(async (plotId) => {
            const p = plotById.get(plotId);
            const token = p?.token ?? plotId.replace(/^near:/, "");
            const owed = nearCoin.filter((g) => g.plot_id === plotId && !g.raised).reduce((t, g) => t + BigInt(g.amount), 0n);
            const balance = BigInt(await view<U128>("ft_balance_of", { account_id: V2 }, token));
            return { sym: p?.symbol ?? token, decimals: p?.decimals ?? 0, owed, balance, ok: balance >= owed };
          }),
        );
        const shortfall = held.filter((h) => !h.ok);
        const ok = missing.length === 0 && unproven.length === 0 && shortfall.length === 0;
        const coinText = held.map((h) => `${units(h.owed, h.decimals)} ${h.sym} still buried, ${units(h.balance, h.decimals)} held`).join("; ");
        return {
          status: ok ? "pass" : "fail",
          detail: ok
            ? `${plural(solana.length + evm.length, "deposit")} found on chain, each with an MPC payload hash on NEAR.${coinText ? ` ${coinText}.` : ""}`
            : `Not found: ${missing.join(", ") || "none"}; no proof hash: ${unproven.join(", ") || "none"}; short: ${shortfall.map((h) => h.sym).join(", ") || "none"}.`,
        };
      },
    ),
    check("v2-accounts", "Every v2 grave NFT controls a NEAR account that has no access keys", "view_access_key_list(g<id>.necropolis-v2.testnet) for every grave", async () => {
      const counts = await Promise.all(
        graves.map(async (g) => {
          const account = `g${g.id}.${V2}`;
          const n = await nearQuery<{ keys: unknown[] }>({ request_type: "view_access_key_list", account_id: account }).then(
            (r) => r.keys.length,
            (e: Error) => {
              if (/UNKNOWN_ACCOUNT/.test(e.message)) return null;
              throw e;
            },
          );
          return { id: g.id, n };
        }),
      );
      const bad = counts.filter((c) => c.n !== 0);
      return {
        status: bad.length === 0 && graves.length > 0 ? "pass" : "fail",
        detail: bad.length === 0 ? `${plural(graves.length, "account")}, 0 keys each.` : `Missing or keyed: ${bad.map((c) => `g${c.id} (${c.n ?? "missing"})`).join(", ")}.`,
        link: graves[0] ? { label: `g${graves[0].id}.${V2}`, href: nearAccountUrl(`g${graves[0].id}.${V2}`) } : undefined,
      };
    }),
    check(
      "v2-supply",
      "v2's $BONES supply is exactly what burials minted minus what risings burned",
      "ft_total_supply() vs. get_bones_log(): every mint minus every burn, each tied to a grave",
      async () => {
        const [supply, log] = await Promise.all([view<U128>("ft_total_supply"), bonesLog()]);
        const sum = log.reduce((t, e) => t + (e.kind === "mint" ? BigInt(e.amount) : e.kind === "burn" ? -BigInt(e.amount) : 0n), 0n);
        const strays = log.filter((e) => !graves.some((g) => String(g.id) === String(e.grave_id)));
        const ok = sum === BigInt(supply) && strays.length === 0 && (log.length === 0 || log[log.length - 1].supply_after === supply);
        return {
          status: ok ? "pass" : "fail",
          detail: `${units(supply, 6)} BONES; ${plural(log.filter((e) => e.kind === "mint").length, "mint")} minus ${plural(log.filter((e) => e.kind === "burn").length, "burn")} come to ${units(sum, 6)}.${
            strays.length ? ` Not tied to a grave: entries ${strays.map((e) => e.i).join(", ")}.` : ""
          }`,
        };
      },
    ),
    check("v2-rules", "v2's code has no method that changes the $BONES mechanic", "get_bones_rules(): setters is empty; tithe 2000 bps, upkeep 1000 bps", async () => {
      const r = await bonesRules;
      const ok = r.setters.length === 0 && r.tithe_bps === 2000 && r.upkeep_bps === 1000;
      return {
        status: ok ? "pass" : "fail",
        detail: `Setters: ${r.setters.length === 0 ? "none" : r.setters.join(", ")}. Tithe ${r.tithe_bps / 100}%, upkeep ${r.upkeep_bps / 100}% of it. New code could still change this until v2 is locked (last check).`,
      };
    }),
    check(
      "v2-raises",
      "Every raise paid 80% to the owner and 20% to the ossuary; Solana payouts were signed by NEAR MPC",
      "get_payout('raise:<id>'): amounts = [amount − tithe, tithe] and signed_at set; on Solana, an MPC signature; NEAR coins are paid by ft_transfer",
      async () => {
        const raised = graves.filter((g) => g.raised);
        const rules = await bonesRules;
        const payouts = await Promise.all(raised.map((g) => view<SignedPayoutJson | null>("get_payout", { key: `raise:${g.id}` })));
        const bad = raised.filter((g, i) => {
          const p = payouts[i];
          if (!p?.signed_at || !raiseSplitHolds(g.amount, g.tithe, p.amounts, rules.tithe_bps)) return true;
          return g.chain !== "near" && p.signatures.length === 0;
        });
        const onNear = raised.filter((g) => g.chain === "near").length;
        return {
          status: bad.length === 0 ? "pass" : "fail",
          detail:
            raised.length === 0
              ? "No v2 grave has been raised yet."
              : bad.length === 0
                ? `${plural(raised.length, "raised grave")}, each split exactly 80/20: ${raised.length - onNear} signed by NEAR MPC on Solana, ${onNear} paid on NEAR.`
                : `Wrong split or unsigned: graves ${bad.map((g) => g.id).join(", ")}.`,
        };
      },
    ),
    check("v2-lock", "v2's code can no longer be changed", `view_access_key_list(${V2}), view_account(${V2}).code_hash`, async () => {
      const [keys, account] = await Promise.all([
        nearQuery<{ keys: unknown[] }>({ request_type: "view_access_key_list", account_id: V2 }),
        nearQuery<{ code_hash: string }>({ request_type: "view_account", account_id: V2 }),
      ]);
      const n = keys.keys.length;
      return {
        status: n === 0 ? "pass" : "note",
        detail:
          n === 0
            ? `Locked: no access keys. Code ${account.code_hash.slice(0, 8)}….`
            : `Not yet: ${plural(n, "access key")} can still deploy new code (now ${account.code_hash.slice(0, 8)}…). Until v2 is locked, read every check above as true of today's code.`,
        link: { label: V2, href: nearAccountUrl(V2) },
      };
    }),
  ]);
}
