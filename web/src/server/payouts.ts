/**
 * Turn MPC signatures stored on NEAR into broadcast transactions.
 *
 * The contract built every byte that was signed. This module only assembles
 * signed transactions and sends them. Signatures are public contract state, so
 * anyone could do the same; the Sexton just does it for convenience.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { createPublicClient, createWalletClient, http, parseTransaction, serializeTransaction, type Hex } from "viem";
import { base, baseSepolia } from "viem/chains";
import type { ChainId } from "@/core/chains";
import { CHAINS } from "@/core/chains";
import { registry, type SignedPayoutJson } from "@/core/near";
import { BurialError } from "./burial";
import { solanaRpcUrl } from "./providers";
import { callContractRaw, parseEvents, sextonEvm, sextonSolana, type RawOutcome } from "./sexton";

const viemChain = (c: ChainId) => (c === "base" ? base : baseSepolia);
const evmRpc = (c: ChainId) => (c === "base" ? process.env.BASE_RPC_URL : process.env.BASE_SEPOLIA_RPC_URL);

function compactU16(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    if (v) b |= 0x80;
    out.push(b);
    if (!v) break;
  }
  return out;
}

/** Assemble a Solana legacy tx: [fee payer sig, ...MPC sigs] + message. */
export function assembleSolana(messageHex: string, mpcSignatures: number[][]): Buffer {
  const msg = Buffer.from(messageHex, "hex");
  const sexton = sextonSolana();
  const feePayerSig = ed25519.sign(msg, sexton.secretKey.slice(0, 32));
  const sigs = [Buffer.from(feePayerSig), ...mpcSignatures.map((s) => Buffer.from(s))];
  const numRequired = msg[0];
  if (sigs.length !== numRequired) throw new BurialError(`Expected ${numRequired} signatures, have ${sigs.length}.`, "SIG_COUNT", 500);
  return Buffer.concat([Buffer.from(compactU16(sigs.length)), ...sigs, msg]);
}

function parseMpcSig(json: string): { scheme: string; signature?: number[]; big_r?: { affine_point: string }; s?: { scalar: string }; recovery_id?: number } {
  const v = JSON.parse(json);
  return typeof v === "string" ? JSON.parse(v) : v;
}

export async function broadcastPayout(p: SignedPayoutJson): Promise<string[]> {
  const chain = p.chain as ChainId;
  // A NEAR coin was paid by ft_transfer inside the contract call: nothing is left to broadcast.
  if (CHAINS[chain].family === "near") {
    if (!p.signed_at) throw new BurialError("This payout hasn't gone out yet.", "UNSENT", 409);
    return [];
  }
  if (!p.signed_at || p.signatures.length === 0) throw new BurialError("This payout has not been signed yet.", "UNSIGNED", 409);
  if (CHAINS[chain].family === "solana") {
    const sigs = p.signatures.map((s) => parseMpcSig(s).signature as number[]);
    const raw = assembleSolana(p.unsigned[0], sigs);
    const conn = new Connection(solanaRpcUrl(chain as "sol" | "sol-devnet"), "confirmed");
    const sig = await conn.sendRawTransaction(raw, { skipPreflight: false });
    return [sig];
  }
  const client = createPublicClient({ chain: viemChain(chain), transport: http(evmRpc(chain)) });
  const hashes: string[] = [];
  for (let i = 0; i < p.unsigned.length; i++) {
    const tx = parseTransaction(`0x${p.unsigned[i]}` as Hex);
    const s = parseMpcSig(p.signatures[i]);
    const point = s.big_r!.affine_point;
    const signed = serializeTransaction(tx, {
      r: `0x${point.slice(2)}` as Hex,
      s: `0x${s.s!.scalar}` as Hex,
      yParity: s.recovery_id as 0 | 1,
    });
    try {
      hashes.push(await client.sendRawTransaction({ serializedTransaction: signed }));
    } catch (e) {
      const m = (e as Error).message;
      if (/nonce too low|already known/i.test(m)) hashes.push("already-broadcast");
      else throw e;
    }
  }
  return hashes;
}

/** Make sure an EVM grave/ossuary address can pay gas for its payout transactions. */
async function fundGas(chain: ChainId, address: string, txs: number, gasLimit: bigint, maxFee: bigint) {
  const client = createPublicClient({ chain: viemChain(chain), transport: http(evmRpc(chain)) });
  const need = gasLimit * maxFee * BigInt(txs);
  const have = await client.getBalance({ address: address as Hex });
  if (have >= need) return;
  const wallet = createWalletClient({ account: sextonEvm(), chain: viemChain(chain), transport: http(evmRpc(chain)) });
  const hash = await wallet.sendTransaction({ to: address as Hex, value: need - have });
  await client.waitForTransactionReceipt({ hash });
}

async function evmGas(chain: ChainId) {
  const client = createPublicClient({ chain: viemChain(chain), transport: http(evmRpc(chain)) });
  const fees = await client.estimateFeesPerGas();
  const maxFee = (fees.maxFeePerGas ?? 1_000_000_000n) * 2n;
  const prio = fees.maxPriorityFeePerGas ?? 1_000_000n;
  return { max_fee_per_gas: maxFee.toString(), max_priority_fee_per_gas: prio.toString(), gas_limit: "90000", maxFee };
}

async function solanaFee(chain: ChainId) {
  const conn = new Connection(solanaRpcUrl(chain as "sol" | "sol-devnet"), "confirmed");
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  return { fee_payer: sextonSolana().publicKey.toBase58(), blockhash };
}

/**
 * Read the payout the call we just made signed. Public RPC is load balanced and
 * a node can lag the one that executed our transaction by a block or two, so a
 * single read may return the pre-callback record or an older signature (Solana
 * re-raises re-sign with a fresh blockhash). Wait for a signed record newer
 * than the one that existed before the call.
 */
async function freshlySigned(key: string, before: SignedPayoutJson | null): Promise<SignedPayoutJson> {
  for (let i = 0; i < 12; i++) {
    const p = await registry.payout(key);
    if (p?.signed_at && p.signatures.length === p.unsigned.length && p.signed_at !== before?.signed_at) return p;
    await new Promise((r) => setTimeout(r, 750));
  }
  throw new BurialError("NEAR signed the payout but the record is not visible yet. Try again in a moment.", "LAGGING", 503);
}

function panicOf(failure: unknown, fallback: string): string {
  return JSON.stringify(failure).match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? fallback;
}

/** Gas for a NEAR-coin payout: storage_deposit, ft_transfer and the callback, with room to spare. */
const NEAR_PAYOUT_TGAS = 150;

/**
 * A NEAR coin leaves the contract by `ft_transfer`, with no MPC signature:
 * the outcome of the call is the payout. The contract releases the payout if
 * the transfer fails, so it can be tried again.
 */
async function nearPaid(res: RawOutcome, key: string, what: string) {
  if (res.failure) throw new BurialError(panicOf(res.failure, `NEAR rejected the ${what}.`), "REJECTED", 400);
  const ev = parseEvents(res.logs);
  if (ev.some((e) => e.event === "payout_failed")) {
    throw new BurialError(`The token refused the transfer, so nothing left the contract. Try the ${what} again.`, "PAYOUT_FAILED", 502);
  }
  if (!ev.some((e) => e.event === "payout_sent")) throw new BurialError(`NEAR did not confirm the ${what}.`, "NOT_SENT", 502);
  return { txs: [res.hash], payout: await registry.payout(key), nearTx: res.hash };
}

export interface RaiseOptions {
  /** a one-time destination for this raise only, in the contract's canonical form */
  recipient?: string;
  /** the owner's signature over the `raise_grave` message naming `recipient` */
  auth?: { nonce: number; signature: string };
}

/**
 * Raise a risen grave. Without a recipient it pays the owner, and anyone may
 * ask. With one, the contract checks the owner's signature over it first.
 * Solana and Base payouts are MPC-signed here and broadcast; a NEAR coin is
 * paid by `ft_transfer` in the same call.
 */
export async function raiseGrave(graveId: number, opts: RaiseOptions = {}) {
  const g = await registry.grave(graveId);
  if (!g) throw new BurialError("Grave not found.", "NOT_FOUND", 404);
  const plot = await registry.plot(g.plot_id);
  if (plot?.state.kind !== "RISEN") throw new BurialError("This grave's plot has not risen.", "NOT_RISEN", 409);
  const chain = g.chain as ChainId;
  const family = CHAINS[chain].family;
  // A one-time recipient is for the first raise only: once a payout is signed, re-raising re-sends that payout.
  if (opts.recipient && g.raised) throw new BurialError("This grave is already raised, so its payout can't be sent elsewhere.", "RAISED", 409);
  const custom = opts.recipient ? { recipient: opts.recipient, auth: opts.auth ?? null } : {};
  if (family === "near") {
    if (g.raised) throw new BurialError("This grave is already raised: its coin left the contract.", "RAISED", 409);
    const res = await callContractRaw("raise_grave", { grave_id: graveId, ...custom }, NEAR_PAYOUT_TGAS);
    return { graveId, ...(await nearPaid(res, `raise:${graveId}`, "raise")) };
  }
  const existing = await registry.payout(`raise:${graveId}`);
  if (existing?.signed_at && family === "evm") {
    // EVM signatures stay valid (fixed nonces): just rebroadcast.
    return { graveId, txs: await broadcastPayout(existing), payout: existing };
  }
  let args: Record<string, unknown>;
  if (family === "solana") {
    args = { grave_id: graveId, solana: await solanaFee(chain), evm: null, ...custom };
  } else {
    const gas = await evmGas(chain);
    await fundGas(chain, g.grave_address, 2, 90_000n, gas.maxFee);
    args = { grave_id: graveId, solana: null, evm: { max_fee_per_gas: gas.max_fee_per_gas, max_priority_fee_per_gas: gas.max_priority_fee_per_gas, gas_limit: gas.gas_limit }, ...custom };
  }
  const res = await callContractRaw("raise_grave", args);
  if (res.failure) throw new BurialError(panicOf(res.failure, "NEAR rejected the raise."), "REJECTED", 400);
  const ev = parseEvents(res.logs);
  if (!ev.some((e) => e.event === "payout_signed")) {
    throw new BurialError("The MPC network did not sign the payout. Try again.", "SIGN_FAILED", 502);
  }
  const payout = await freshlySigned(`raise:${graveId}`, existing);
  const txs = await broadcastPayout(payout);
  return { graveId, txs, payout, nearTx: res.hash };
}

export async function claimShare(graveId: number, eventId: number) {
  const ev = (await registry.events()).find((e) => e.id === eventId);
  if (!ev) throw new BurialError("Resurrection event not found.", "NOT_FOUND", 404);
  const chain = ev.chain as ChainId;
  const args: Record<string, unknown> = { grave_id: graveId, event_id: eventId, recipient: null, auth: null, solana: null, evm: null };
  const key = `share:${graveId}:${eventId}`;
  if (CHAINS[chain].family === "near") return nearPaid(await callContractRaw("claim_share", args, NEAR_PAYOUT_TGAS), key, "claim");
  if (CHAINS[chain].family === "solana") args.solana = await solanaFee(chain);
  else {
    const gas = await evmGas(chain);
    const ossuary = await registry.ossuary(ev.chain);
    if (ossuary) await fundGas(chain, ossuary, 1, 90_000n, gas.maxFee);
    args.evm = { max_fee_per_gas: gas.max_fee_per_gas, max_priority_fee_per_gas: gas.max_priority_fee_per_gas, gas_limit: gas.gas_limit };
  }
  const before = await registry.payout(key);
  const res = await callContractRaw("claim_share", args);
  if (!parseEvents(res.logs).some((e) => e.event === "payout_signed")) {
    throw new BurialError("The MPC network did not sign the claim. Try again.", "SIGN_FAILED", 502);
  }
  const payout = await freshlySigned(key, before);
  return { txs: await broadcastPayout(payout), payout, nearTx: res.hash };
}

/** Pay a $BONES holder their share of a rising, to their own key on the risen chain. */
export async function claimBones(eventId: number, holder: string) {
  const ev = (await registry.events()).find((e) => e.id === eventId);
  if (!ev) throw new BurialError("Resurrection event not found.", "NOT_FOUND", 404);
  const chain = ev.chain as ChainId;
  const args: Record<string, unknown> = { event_id: eventId, holder, recipient: null, auth: null, solana: null, evm: null };
  const key = `bones:${eventId}:${holder}`;
  if (CHAINS[chain].family === "near") return nearPaid(await callContractRaw("claim_bones", args, NEAR_PAYOUT_TGAS), key, "claim");
  if (CHAINS[chain].family === "solana") args.solana = await solanaFee(chain);
  else {
    const gas = await evmGas(chain);
    const ossuary = await registry.ossuary(ev.chain);
    if (ossuary) await fundGas(chain, ossuary, 1, 90_000n, gas.maxFee);
    args.evm = { max_fee_per_gas: gas.max_fee_per_gas, max_priority_fee_per_gas: gas.max_priority_fee_per_gas, gas_limit: gas.gas_limit };
  }
  const before = await registry.payout(key);
  const res = await callContractRaw("claim_bones", args);
  if (res.failure) {
    const m = JSON.stringify(res.failure);
    throw new BurialError(m.match(/Smart contract panicked: ([^"\\]+)/)?.[1] ?? "NEAR rejected the claim.", "REJECTED", 400);
  }
  if (!parseEvents(res.logs).some((e) => e.event === "payout_signed")) {
    throw new BurialError("The MPC network did not sign the claim. Try again.", "SIGN_FAILED", 502);
  }
  const payout = await freshlySigned(key, before);
  return { txs: await broadcastPayout(payout), payout, nearTx: res.hash };
}

/**
 * For a named NEAR holder, who sends `claim_bones` from their own wallet: the
 * fee-payer / gas fields the payout needs on the risen coin's chain.
 */
export async function claimChainArgs(eventId: number) {
  const ev = (await registry.events()).find((e) => e.id === eventId);
  if (!ev) throw new BurialError("Resurrection event not found.", "NOT_FOUND", 404);
  const chain = ev.chain as ChainId;
  if (CHAINS[chain].family === "near") return { chain, solana: null, evm: null };
  if (CHAINS[chain].family === "solana") return { chain, solana: await solanaFee(chain), evm: null };
  const gas = await evmGas(chain);
  const ossuary = await registry.ossuary(ev.chain);
  if (ossuary) await fundGas(chain, ossuary, 1, 90_000n, gas.maxFee);
  return {
    chain,
    solana: null,
    evm: { max_fee_per_gas: gas.max_fee_per_gas, max_priority_fee_per_gas: gas.max_priority_fee_per_gas, gas_limit: gas.gas_limit },
  };
}

/**
 * For a grave owned by a named NEAR account, which raises it from its own
 * wallet: the fee-payer / gas fields a Solana or Base payout needs. A NEAR
 * coin needs none.
 */
export async function raiseChainArgs(graveId: number) {
  const g = await registry.grave(graveId);
  if (!g) throw new BurialError("Grave not found.", "NOT_FOUND", 404);
  const chain = g.chain as ChainId;
  if (CHAINS[chain].family === "near") return { chain, solana: null, evm: null };
  if (CHAINS[chain].family === "solana") return { chain, solana: await solanaFee(chain), evm: null };
  const gas = await evmGas(chain);
  await fundGas(chain, g.grave_address, 2, 90_000n, gas.maxFee);
  return {
    chain,
    solana: null,
    evm: { max_fee_per_gas: gas.max_fee_per_gas, max_priority_fee_per_gas: gas.max_priority_fee_per_gas, gas_limit: gas.gas_limit },
  };
}

/** Broadcast a payout the MPC network already signed (anyone may; the destination is fixed in it). */
export async function broadcastSigned(key: string) {
  for (let i = 0; i < 20; i++) {
    const p = await registry.payout(key);
    if (p?.signed_at && p.signatures.length === p.unsigned.length) return { txs: await broadcastPayout(p), payout: p };
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new BurialError("No signed payout found for this claim yet.", "NOT_SIGNED", 404);
}

export function explorerFor(chain: ChainId, sig: string) {
  return CHAINS[chain].explorer.tx(sig);
}

export const _test = { compactU16, PublicKey, bs58 };
