/**
 * NEAR coins (NEP-141), buried on NEAR itself.
 *
 *  prepare → the Sexton, as one coroner, appraises the exact burial (token,
 *            sender, nonce and amount) with `appraise_near`. The other
 *            coroners add theirs (scripts/coroner.ts). Nothing moves yet.
 *  send    → the holder's own NEAR wallet calls `ft_transfer_call` on the
 *            token, to the contract, with that nonce. With a quorum of
 *            appraisals the contract mints the grave in the same call; without
 *            one, NEP-141 hands the whole amount back.
 *
 * No grave address and no MPC read: NEAR itself guarantees the coin arrived
 * before the token calls `ft_on_transfer`. The contract holds the coin.
 */
import { appraise, eligibility, type AppraisalJson, type Eligibility } from "@/core/appraisal";
import { isNearAccountId, normalizeToken } from "@/core/chains";
import { diagnose, type Diagnosis } from "@/core/death";
import { CONTRACT_ID, graveIdOfAccount, nearView, plotId, registry, type PlotJson } from "@/core/near";
import { BurialError } from "./burial";
import { getDossier } from "./dossier";
import { callContractRaw, parseEvents } from "./sexton";

/** `get_near_burial`: where a NEAR burial stands before the coin is sent. */
export interface NearBurialStatusJson {
  path: string;
  /** appraisals that would count if the coin arrived now */
  appraisals: number;
  needed: number;
  opens_plot: boolean;
  /** unix seconds when the oldest counting appraisal stops counting */
  valid_until: string | null;
  registered: boolean;
}

interface FtMetadata {
  name: string;
  symbol: string;
  decimals: number;
}

const ftMetadata = (token: string) => nearView<FtMetadata>("ft_metadata", {}, token);
const ftBalance = (token: string, account: string) => nearView<string>("ft_balance_of", { account_id: account }, token);

export const nearBurialStatus = (token: string, sender: string, nonce: number, amount: string) =>
  nearView<NearBurialStatusJson>("get_near_burial", { token, sender, nonce, amount });

export type NearAppraisal =
  | { ok: true; json: AppraisalJson; summary: string; decimals: number; d: Diagnosis; el: Eligibility; plot: PlotJson | null; valueUsd: number; weightUsd: number; priceUsd: number; capUsd: number }
  | { ok: false; reason: string; code: string };

/**
 * A coroner's own appraisal of a NEAR burial, before the coin moves: the
 * sender must hold the amount now, and the coin must be dead enough to bury.
 * Every coroner reads this for itself, from the token and its market.
 */
export async function appraiseNearBurial(token: string, sender: string, amount: bigint): Promise<NearAppraisal> {
  const [meta, balance] = await Promise.all([
    ftMetadata(token).catch(() => null),
    ftBalance(token, sender).catch(() => null),
  ]);
  if (!meta) return { ok: false, reason: `${token} isn't a NEP-141 token on this network.`, code: "NO_TOKEN" };
  if (balance === null || BigInt(balance) < amount) return { ok: false, reason: `${sender} doesn't hold that many ${meta.symbol}.`, code: "INSUFFICIENT_BALANCE" };
  const [dossier, plot] = await Promise.all([
    getDossier("near", token, { history: true, safety: true }),
    registry.plot(plotId("near", token)).catch(() => null),
  ]);
  const d = diagnose(dossier);
  const el = eligibility(d, dossier, plot?.state.kind);
  if (!el.ok) return { ok: false, reason: el.reason, code: el.code };
  const ui = Number(amount) / 10 ** meta.decimals;
  const ap = appraise(dossier, d, ui, meta.decimals, !plot);
  return {
    ok: true,
    json: ap.json,
    decimals: meta.decimals,
    d,
    el,
    plot,
    valueUsd: ap.valueUsd,
    weightUsd: ap.weightUsd,
    priceUsd: ap.priceUsd,
    capUsd: ap.capUsd,
    summary: `${ui} ${ap.json.symbol} from ${sender}, value $${ap.valueUsd.toFixed(2)}, weight $${ap.weightUsd.toFixed(2)}, death score ${ap.json.death_score}${plot ? "" : ", opens the plot"}`,
  };
}

export interface NearPrepareInput {
  token: string;
  sender: string;
  /** base units */
  amount: string;
}

/**
 * Open a NEAR burial: check it, pick its nonce, and file the Sexton's
 * appraisal. The holder sends the coin once enough coroners have appraised.
 */
export async function prepareNearBurial(input: NearPrepareInput) {
  const ref = normalizeToken("near", String(input.token ?? ""));
  const token = ref.address;
  const sender = String(input.sender ?? "").trim().toLowerCase();
  if (!isNearAccountId(sender)) throw new BurialError("Connect the NEAR account that holds the coin.", "BAD_SENDER");
  if (sender === CONTRACT_ID || graveIdOfAccount(sender) !== null) throw new BurialError("A grave's own account can't bury.", "BAD_SENDER");
  if (token === CONTRACT_ID) throw new BurialError("$BONES can't be buried.", "NATIVE_ASSET");
  if (!/^[1-9]\d{0,38}$/.test(String(input.amount ?? ""))) throw new BurialError("Choose an amount to bury.", "ZERO_AMOUNT");
  const amount = BigInt(input.amount);

  const mine = await appraiseNearBurial(token, sender, amount);
  if (!mine.ok) throw new BurialError(mine.reason, mine.code);

  const nonce = Math.floor(Math.random() * 2 ** 31);
  const res = await callContractRaw("appraise_near", { token, sender, nonce, amount: amount.toString(), appraisal: mine.json }, 30);
  if (res.failure || !parseEvents(res.logs).some((e) => e.event === "appraisal_reported")) {
    const why = JSON.stringify(res.failure ?? "").match(/Smart contract panicked: ([^"\\]+)/)?.[1];
    throw new BurialError(`The coroner couldn't file its appraisal${why ? `: ${why}` : "."}`, "APPRAISAL_REFUSED", 502);
  }

  // The contract must hold a balance with the token before it can receive it (NEP-145).
  const [status, storage] = await Promise.all([
    nearBurialStatus(token, sender, nonce, amount.toString()),
    nearView<unknown>("storage_balance_of", { account_id: CONTRACT_ID }, token).catch(() => null),
  ]);
  let storageDeposit: string | null = null;
  if (storage === null) {
    const bounds = await nearView<{ min: string }>("storage_balance_bounds", {}, token).catch(() => null);
    storageDeposit = bounds?.min ?? "1250000000000000000000";
  }

  return {
    chain: "near" as const,
    token,
    sender,
    nonce,
    amount: amount.toString(),
    path: status.path,
    decimals: mine.decimals,
    symbol: mine.json.symbol,
    name: mine.json.name,
    status,
    storageDeposit,
    appraisal: { valueUsd: mine.valueUsd, weightUsd: mine.weightUsd, priceUsd: mine.priceUsd, capUsd: mine.capUsd },
    eligibility: mine.el,
    diagnosis: { condition: mine.d.condition, deathScore: mine.d.deathScore, headline: mine.d.headline },
    opensPlot: !mine.plot,
    nearTx: res.hash,
  };
}

export type NearPrepared = Awaited<ReturnType<typeof prepareNearBurial>>;
