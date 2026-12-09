import { describe, expect, it } from "vitest";
import { caip19, normalizeToken } from "@/core/chains";
import { actionMessage, bonesTransferMessage, CONTRACT_ID } from "@/core/near";
import { canonicalPayout, defaultRecipient, receiverAccountId, signerKind } from "@/lib/ownerAction";

describe("owner action messages", () => {
  it("matches the contract's canonical message byte for byte", () => {
    // Same vector as contract/src/auth.rs `message_format`.
    expect(actionMessage("set_epitaph", 7, [["epitaph", "gm"]], 3)).toBe(
      `Necropolis v1\ncontract: ${CONTRACT_ID}\naction: set_epitaph\ngrave: 7\nepitaph: gm\nnonce: 3`,
    );
  });

  it("builds the $BONES transfer message the contract verifies", () => {
    // contract/src/tests.rs `wallet_holders_move_bones_with_a_signature` checks a real ed25519 signature over this string.
    expect(bonesTransferMessage("alice.testnet", "4000000", 0)).toBe(
      `Necropolis v1\ncontract: ${CONTRACT_ID}\naction: transfer_bones\nreceiver: alice.testnet\namount: 4000000\nnonce: 0`,
    );
  });

  it("maps a Solana address to its 64-hex implicit account", () => {
    const r = receiverAccountId(" 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM ");
    expect(r.kind).toBe("solana");
    expect(r.accountId).toMatch(/^[0-9a-f]{64}$/);
    expect(signerKind(r.accountId)).toBe("solana");
  });

  it("lowercases EVM receivers into eth-implicit accounts", () => {
    const r = receiverAccountId("0xABCDEF0123456789abcdef0123456789ABCDEF01");
    expect(r).toEqual({ accountId: "0xabcdef0123456789abcdef0123456789abcdef01", kind: "evm" });
    expect(signerKind(r.accountId)).toBe("evm");
  });

  it("accepts named NEAR accounts and rejects junk", () => {
    expect(receiverAccountId("alice.testnet")).toEqual({ accountId: "alice.testnet", kind: "near" });
    expect(() => receiverAccountId("not an account!")).toThrow();
  });

  it("canonicalises payout addresses the way the contract stores them", () => {
    expect(canonicalPayout("base-sepolia", "0xAbCdEf0123456789abcdef0123456789aBcDeF01")).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
    expect(canonicalPayout("sol-devnet", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM")).toBe("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
    expect(() => canonicalPayout("sol-devnet", "0xabcdef0123456789abcdef0123456789abcdef01")).toThrow();
    expect(() => canonicalPayout("base-sepolia", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM")).toThrow();
    // NEAR coins pay NEAR accounts (contract: canonical_address(Chain::Near, …) parses an AccountId).
    expect(canonicalPayout("near", " Savings.Testnet ")).toBe("savings.testnet");
    expect(() => canonicalPayout("near", "0xabc not an account")).toThrow();
  });

  it("signs a one-time raise recipient in the contract's raise_grave message", () => {
    // contract/src/lib.rs `raise_grave`: authorize(&g, "raise_grave", &[("recipient", r)], auth)
    expect(actionMessage("raise_grave", 4, [["recipient", "bagyard-sexton.testnet"]], 2)).toBe(
      `Necropolis v1\ncontract: ${CONTRACT_ID}\naction: raise_grave\ngrave: 4\nrecipient: bagyard-sexton.testnet\nnonce: 2`,
    );
  });

  it("knows where a raise pays without a recipient, as the contract's default_recipient does", () => {
    const solOwner = receiverAccountId("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM").accountId;
    // a payout address on the grave's chain wins
    expect(defaultRecipient("sol-devnet", solOwner, "3dowrH8pUtmCzKR8DwsK9rHq2gBGqiV8FTzK2tZA45Mx")).toBe("3dowrH8pUtmCzKR8DwsK9rHq2gBGqiV8FTzK2tZA45Mx");
    // else the owner's own wallet, when it's on the grave's chain
    expect(defaultRecipient("sol-devnet", solOwner, null)).toBe("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
    expect(defaultRecipient("base-sepolia", "0xabcdef0123456789abcdef0123456789abcdef01", null)).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
    expect(defaultRecipient("base-sepolia", solOwner, null)).toBeNull();
    // a NEAR coin always has a NEAR account to pay: the owner's
    expect(defaultRecipient("near", "bagyard.testnet", null)).toBe("bagyard.testnet");
    expect(defaultRecipient("sol-devnet", "bagyard.testnet", null)).toBeNull();
  });
});

describe("NEAR coins", () => {
  it("identifies a NEP-141 token by its account", () => {
    expect(normalizeToken("near", " DeadCoin.Bagyard.Testnet ")).toEqual({ chain: "near", address: "deadcoin.bagyard.testnet" });
    expect(caip19({ chain: "near", address: "deadcoin.bagyard.testnet" })).toMatch(/^near:(testnet|mainnet)\/nep141:deadcoin\.bagyard\.testnet$/);
  });

  it("refuses wrapped NEAR, stables and junk", () => {
    expect(() => normalizeToken("near", "wrap.near")).toThrow(/cannot be buried/);
    expect(() => normalizeToken("near", "usdt.tether-token.near")).toThrow(/cannot be buried/);
    expect(() => normalizeToken("near", "So11111111111111111111111111111111111111112!")).toThrow(/NEAR token contract/);
  });
});
