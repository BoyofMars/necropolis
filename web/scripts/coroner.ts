/**
 * Run one extra coroner for the v2 contract (see src/server/coroner.ts).
 *
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet             # watch and report every 10 s
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet --once      # one pass
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet --dry-run   # decide, send nothing
 *
 * Options:
 *   --account <id>       the coroner, or CORONER_NEAR_ACCOUNT. It must be one of the contract's coroners.
 *   --contract <id>      default V2_CONTRACT_ID, else necropolis-v2.testnet. Testnet only.
 *   --interval <s>       seconds between passes, default 10
 *   --solana-rpc <url>   this coroner's own Solana devnet RPC (default SOLANA_DEVNET_RPC_URL, else the public one)
 *   --near-rpc <url>     this coroner's own NEAR RPC (default NEXT_PUBLIC_NEAR_RPC_URL, else FastNEAR)
 *
 * The key comes from CORONER_NEAR_PRIVATE_KEY, else near-cli's
 * ~/.near-credentials/testnet/<account>.json. It is never printed. A
 * function-call key limited to the contract is enough.
 *
 * This reads no .env file: a coroner shares neither keys nor settings with
 * the Sexton's server. Run one process per coroner, ideally on its own
 * machine with its own RPCs.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

function privateKey(account: string): string {
  const fromEnv = process.env.CORONER_NEAR_PRIVATE_KEY;
  if (fromEnv && (!process.env.CORONER_NEAR_ACCOUNT || process.env.CORONER_NEAR_ACCOUNT === account)) return fromEnv;
  const path = join(homedir(), ".near-credentials", "testnet", `${account}.json`);
  if (!existsSync(path)) throw new Error(`No key for ${account}: set CORONER_NEAR_PRIVATE_KEY, or add ${path}.`);
  return (JSON.parse(readFileSync(path, "utf8")) as { private_key: string }).private_key;
}

async function main() {
  const account = opt("account") ?? process.env.CORONER_NEAR_ACCOUNT;
  const contract = opt("contract") ?? process.env.V2_CONTRACT_ID ?? "necropolis-v2.testnet";
  const interval = Number(opt("interval") ?? 10);
  const once = argv.includes("--once");
  const dryRun = argv.includes("--dry-run");
  if (!account) throw new Error("Name the coroner: --account <id> (or CORONER_NEAR_ACCOUNT).");
  if (!account.endsWith(".testnet") || !contract.endsWith(".testnet")) throw new Error("The coroner runner is testnet only.");
  if (!(interval >= 2)) throw new Error("--interval is at least 2 seconds.");

  // Every module below reads these when it loads.
  process.env.NEXT_PUBLIC_CONTRACT_ID = contract;
  process.env.NEXT_PUBLIC_NETWORK = "testnet";
  if (opt("solana-rpc")) process.env.SOLANA_DEVNET_RPC_URL = opt("solana-rpc");
  if (opt("near-rpc")) process.env.NEXT_PUBLIC_NEAR_RPC_URL = opt("near-rpc");
  const { Account, KeyPair } = await import("near-api-js");
  const { NEAR_RPC, nearTxUrl, nearView } = await import("../src/core/near");
  const { solanaRpcUrl } = await import("../src/server/providers");
  const { coronerTick } = await import("../src/server/coroner");
  const { callerFor } = await import("../src/server/sexton");

  // The contract runs v2 and counts this account as a coroner.
  const quorum = await nearView<{ min_coroners: number; max_report_age_secs: number }>("get_quorum").catch((e: Error) => {
    throw new Error(`${contract} does not answer get_quorum, so it is not a v2 contract (${e.message}).`);
  });
  const coroners = await nearView<string[]>("get_coroners");
  if (!coroners.includes(account)) throw new Error(`${account} is not a coroner of ${contract} (coroners: ${coroners.join(", ")}).`);

  // The key is on the account, and may call the contract.
  const key = privateKey(account);
  const publicKey = KeyPair.fromString(key as Parameters<typeof KeyPair.fromString>[0]).getPublicKey().toString();
  const res = await fetch(NEAR_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "coroner",
      method: "query",
      params: { request_type: "view_access_key", finality: "final", account_id: account, public_key: publicKey },
    }),
  });
  const access = (await res.json()) as { result?: { permission: "FullAccess" | { FunctionCall: { receiver_id: string } } } };
  const permission = access.result?.permission;
  if (!permission) throw new Error(`The key for ${account} is not on the account.`);
  if (permission !== "FullAccess" && permission.FunctionCall.receiver_id !== contract) throw new Error(`The key for ${account} cannot call ${contract}.`);

  const call = callerFor(new Account(account, NEAR_RPC, key as ConstructorParameters<typeof Account>[2]));
  const solHost = new URL(solanaRpcUrl("sol-devnet")).host;
  console.log(`Coroner ${account} on ${contract}: quorum ${quorum.min_coroners} of ${coroners.length}, reports count within ${quorum.max_report_age_secs} s.`);
  console.log(`Reads Solana devnet at ${solHost} and NEAR at ${new URL(NEAR_RPC).host}.${dryRun ? " Dry run: sends nothing." : ""}`);

  const stamp = () => new Date().toISOString().slice(0, 19) + "Z";
  let stop = false;
  process.on("SIGINT", () => {
    stop = true;
    console.log("Stopping after this pass.");
  });
  while (!stop) {
    try {
      const actions = await coronerTick({ me: account, call, dryRun, log: (l) => console.log(`[${stamp()}] ${l}`) });
      for (const a of actions) console.log(`[${stamp()}] ${a.kind} ${a.target}: ${a.outcome}${a.nearTx ? `  ${nearTxUrl(a.nearTx)}` : ""}`);
    } catch (e) {
      console.error(`[${stamp()}] pass failed: ${(e as Error).message}`);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
