/**
 * Re-check every live claim in the README from public RPCs.
 *
 *   npm run verify
 *
 * Reads NEAR testnet, Solana devnet and Base Sepolia directly. No keys, no
 * server of ours. First the locked v1 contract the app runs, then v2 on
 * necropolis-v2.testnet. Exits non-zero if any claim fails.
 */
import { runChecks, summarize, type Check } from "../src/core/verify";
import { V2_CONTRACT_ID, runV2Checks } from "../src/core/verify-v2";

const mark = { pass: "✓", fail: "✗", note: "·" } as const;

function print(title: string, checks: Check[]) {
  console.log(`\n${title}\n`);
  for (const c of checks) {
    console.log(`${mark[c.status]} ${c.claim}`);
    console.log(`    ${c.detail}`);
    console.log(`    how: ${c.how}`);
  }
  const s = summarize(checks);
  console.log(`\n${s.passed}/${s.total} claims hold${s.notes ? ` (${s.notes} note${s.notes === 1 ? "" : "s"})` : ""}.`);
  return s.passed === s.total;
}

async function main() {
  // One after the other: the public RPCs rate-limit by IP.
  const v1 = print("v1, the locked contract necropolis.wtf runs", await runChecks());
  const v2 = print(`v2, on ${V2_CONTRACT_ID} (not locked, not yet used by the app)`, await runV2Checks());
  process.exit(v1 && v2 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
