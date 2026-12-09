import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { depositProblem, sendFailure } from "@/server/intents";

const owner = Keypair.generate();
const mint = Keypair.generate().publicKey;
const deposit = Keypair.generate().publicKey;
const source = getAssociatedTokenAddressSync(mint, owner.publicKey);
const depositAta = getAssociatedTokenAddressSync(mint, deposit, true);
const BLOCKHASH = "11111111111111111111111111111111";

function tx(...ixs: Parameters<Transaction["add"]>) {
  const t = new Transaction({ feePayer: owner.publicKey, blockhash: BLOCKHASH, lastValidBlockHeight: 1 }).add(...ixs);
  t.sign(owner);
  return t;
}

const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 })];
const openAta = (to: PublicKey, ata: PublicKey) => createAssociatedTokenAccountIdempotentInstruction(owner.publicKey, ata, to, mint);
const transfer = (to: PublicKey) => createTransferCheckedInstruction(source, mint, to, owner.publicKey, 1_000n, 6, [], TOKEN_PROGRAM_ID);

describe("the cash-out relay only broadcasts deposits", () => {
  it("accepts a signed transfer into the deposit address's token account", () => {
    expect(depositProblem(tx(...budget, openAta(deposit, depositAta), transfer(depositAta)), deposit.toBase58())).toBeNull();
  });

  it("refuses a transfer to anywhere else", () => {
    const other = Keypair.generate().publicKey;
    const otherAta = getAssociatedTokenAddressSync(mint, other, true);
    expect(depositProblem(tx(openAta(other, otherAta), transfer(otherAta)), deposit.toBase58())).toMatch(/deposit address/);
  });

  it("refuses anything that isn't one token transfer", () => {
    const sol = SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: deposit, lamports: 1 });
    expect(depositProblem(tx(sol, transfer(depositAta)), deposit.toBase58())).toMatch(/programs/);
    expect(depositProblem(tx(transfer(depositAta), transfer(depositAta)), deposit.toBase58())).toMatch(/one token transfer/);
  });

  it("explains a refused send in words a wallet owner can act on", () => {
    expect(
      sendFailure("Simulation failed. \nMessage: Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.. \nLogs: []"),
    ).toMatch(/enough SOL/);
    // What the public mainnet RPC actually says, with an empty fee payer.
    const bare = "Simulation failed. \nMessage: Transaction simulation failed. \nLogs: \n[]. \nCatch the `SendTransactionError` and call `getLogs()` on it for full details.";
    expect(sendFailure(bare, 0)).toMatch(/enough SOL/);
    expect(sendFailure(bare, 1_000_000_000)).toBe("Solana's simulation refused the transfer. Nothing was sent.");
    expect(sendFailure("Simulation failed. \nMessage: Transaction simulation failed: Blockhash not found. \n")).toMatch(/expired/);
    expect(sendFailure("Simulation failed. \nMessage: Transaction simulation failed: Error processing Instruction 3: custom program error: 0x1. \n")).toBe(
      "Solana refused the transfer: Error processing Instruction 3: custom program error: 0x1. Nothing was sent.",
    );
  });

  it("refuses an unsigned transaction", () => {
    const t = new Transaction({ feePayer: owner.publicKey, blockhash: BLOCKHASH, lastValidBlockHeight: 1 }).add(transfer(depositAta));
    expect(depositProblem(t, deposit.toBase58())).toMatch(/signed/);
  });
});
