import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VENUE_PROGRAMS, WSOL, bondingCurve, marketLayout, migrationPool, solUsdFeedAccount, type Venue } from "@/core/venues";

/** The mainnet accounts the contract's own tests read, in the order the contract reads them. */
interface Fixture {
  accounts: { key: string; owner: string; data: string }[];
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`../../../../contract/fixtures/mainnet/${name}.json`, import.meta.url), "utf8")) as Fixture;

function layoutOf(name: string, token: string) {
  const [market] = fixture(name).accounts;
  const venue = VENUE_PROGRAMS.sol[market.owner];
  expect(venue, `${name} is owned by a mainnet venue program`).toBeDefined();
  return marketLayout(venue as Venue, market.key, Buffer.from(market.data, "hex"), token);
}

describe("market accounts for the v2 contract", () => {
  it.each([
    ["raydium_v4_meme_sol", "RaydiumAmmV4", true],
    ["raydium_v4_sol_usdc", "RaydiumAmmV4", false],
    ["pumpswap_sol", "PumpSwap", true],
    ["pumpswap_custom_quote", "PumpSwap", false],
  ] as const)("asks for the same pool accounts, in the same order, as the contract: %s", (name, venue, solQuoted) => {
    const { accounts } = fixture(name);
    const token = accounts[3].key;
    const l = layoutOf(name, token);
    expect(l.venue).toBe(venue);
    expect(l.keys).toEqual(accounts.map((a) => a.key));
    expect(l.solQuoted).toBe(solQuoted);
    expect(l.graduated).toBe(false);
  });

  it("asks a live bonding curve for [curve, mint] and the SOL/USD feed", () => {
    const { accounts } = fixture("pump_curve_live");
    const l = layoutOf("pump_curve_live", accounts[1].key);
    expect(l).toMatchObject({ venue: "PumpCurve", keys: accounts.map((a) => a.key), quoteMint: WSOL, solQuoted: true, graduated: false });
  });

  it("sees a graduated curve, and an old curve without a quote mint as SOL-paired", () => {
    const { accounts } = fixture("pump_curve_graduated");
    const l = layoutOf("pump_curve_graduated", accounts[1].key);
    expect(l).toMatchObject({ graduated: true, quoteMint: WSOL });
  });

  it("refuses a curve that is not the token's, and a pool that does not trade it", () => {
    const curve = fixture("pump_curve_live").accounts[0];
    const other = fixture("pumpswap_sol").accounts[3].key;
    expect(() => marketLayout("PumpCurve", curve.key, Buffer.from(curve.data, "hex"), other)).toThrow("not this token's bonding curve");
    expect(() => layoutOf("pumpswap_sol", fixture("raydium_v4_meme_sol").accounts[3].key)).toThrow("pool does not trade this token");
  });

  it("derives pump.fun's addresses the way the contract does", () => {
    const curve = fixture("pump_curve_live").accounts;
    expect(bondingCurve(curve[1].key)).toBe(curve[0].key);
    // both PumpSwap fixtures were created by pump.fun's migration
    for (const name of ["pumpswap_sol", "pumpswap_custom_quote"]) {
      const { accounts } = fixture(name);
      const quote = layoutOf(name, accounts[3].key).quoteMint;
      expect(migrationPool(accounts[3].key, quote)).toBe(accounts[0].key);
    }
  });

  it("finds Pyth's SOL/USD account", () => {
    expect(solUsdFeedAccount()).toBe(fixture("pyth_sol_usd").accounts[0].key);
  });
});
