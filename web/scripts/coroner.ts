/**
 * Run extra coroners for the v2 contract (see src/server/coroner.ts).
 *
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet             # watch and report every 10 s
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet --once      # one pass
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet --dry-run   # decide, send nothing
 *   npx tsx scripts/coroner.ts --account necropolis-coroner-2.testnet,necropolis-coroner-3.testnet
 *
 * Options:
 *   --account <id>       a coroner to sign for: repeat it, or give a comma list, for any number of
 *                        coroners. Else CORONER_NEAR_ACCOUNTS (comma list) or CORONER_NEAR_ACCOUNT.
 *                        Each must be one of the contract's coroners.
 *   --contract <id>      default V2_CONTRACT_ID, else necropolis-v2.testnet. Testnet only.
 *   --interval <s>       seconds between passes, default 10
 *   --solana-rpc <url>   the Solana devnet RPC to read (default SOLANA_DEVNET_RPC_URL, else the public one)
 *   --near-rpc <url>     the NEAR RPC to read (default NEXT_PUBLIC_NEAR_RPC_URL, else FastNEAR)
 *
 * Each coroner's key comes from near-cli's ~/.near-credentials/testnet/<account>.json,
 * or, when the runner signs for one coroner only, from CORONER_NEAR_PRIVATE_KEY.
 * Keys are never printed. A function-call key limited to the contract is enough.
 *
 * Every coroner runs its own loop: it reads the chains and the contract itself,
 * makes its own report and signs it with its own key, exactly as if it ran in a
 * process of its own. Signing for several coroners in one process is for
 * testnet convenience; their reports are only as independent as the machines
 * and RPCs they read from, so a real deployment runs one process per coroner,
 * each on its own machine with its own RPCs.
 *
 * This reads no .env file: a coroner shares neither keys nor settings with
 * the Sexton's server.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { coronerAccounts } from "../src/core/coroner";

const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

function privateKey(account: string, only: boolean): string {
  const fromEnv = process.env.CORONER_NEAR_PRIVATE_KEY;
  if (fromEnv && only && (!process.env.CORONER_NEAR_ACCOUNT || process.env.CORONER_NEAR_ACCOUNT === account)) return fromEnv;
  const path = join(homedir(), ".near-credentials", "testnet", `${account}.json`);
  if (!existsSync(path)) {
    throw new Error(`No key for ${account}: add ${path}${only ? ", or set CORONER_NEAR_PRIVATE_KEY" : ""}.`);
  }
  return (JSON.parse(readFileSync(path, "utf8")) as { private_key: string }).private_key;
}

async function main() {
  const accounts = coronerAccounts(argv, process.env);
  const contract = opt("contract") ?? process.env.V2_CONTRACT_ID ?? "necropolis-v2.testnet";
  const interval = Number(opt("interval") ?? 10);
  const once = argv.includes("--once");
  const dryRun = argv.includes("--dry-run");
  if (accounts.length === 0) throw new Error("Name the coroners: --account <id>[,<id>…] (or CORONER_NEAR_ACCOUNTS).");
  if (!contract.endsWith(".testnet") || accounts.some((a) => !a.endsWith(".testnet"))) throw new Error("The coroner runner is testnet only.");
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
  const { TxLookupProvider } = await import("../src/server/nearRpc");

  // The contract runs v2 and counts every one of these accounts as a coroner.
  const quorum = await nearView<{ min_coroners: number; max_report_age_secs: number }>("get_quorum").catch((e: Error) => {
    throw new Error(`${contract} does not answer get_quorum, so it is not a v2 contract (${e.message}).`);
  });
  const coroners = await nearView<string[]>("get_coroners");
  const strangers = accounts.filter((a) => !coroners.includes(a));
  if (strangers.length > 0) throw new Error(`Not coroners of ${contract}: ${strangers.join(", ")} (coroners: ${coroners.join(", ")}).`);

  // Each key is on its account, and may call the contract.
  const signers = await Promise.all(
    accounts.map(async (account) => {
      const key = privateKey(account, accounts.length === 1);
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
      // an RPC error on a send is checked against the chain before it counts as a failure
      const provider = new TxLookupProvider(NEAR_RPC);
      return { account, call: callerFor(new Account(account, provider, key as ConstructorParameters<typeof Account>[2])) };
    }),
  );

  const solHost = new URL(solanaRpcUrl("sol-devnet")).host;
  const who = accounts.length === 1 ? `Coroner ${accounts[0]}` : `${accounts.length} coroners (${accounts.join(", ")})`;
  console.log(`${who} on ${contract}: quorum ${quorum.min_coroners} of ${coroners.length}, reports count within ${quorum.max_report_age_secs} s.`);
  console.log(`Reads Solana devnet at ${solHost} and NEAR at ${new URL(NEAR_RPC).host}.${dryRun ? " Dry run: sends nothing." : ""}`);

  const stamp = () => new Date().toISOString().slice(0, 19) + "Z";
  let stop = false;
  process.on("SIGINT", () => {
    stop = true;
    console.log("Stopping after this pass.");
  });

  // One loop per coroner, so one coroner waiting on the MPC network never holds up another.
  await Promise.all(
    signers.map(async ({ account, call }) => {
      const tag = accounts.length === 1 ? "" : ` ${account}`;
      const print = (l: string) => console.log(`[${stamp()}]${tag} ${l}`);
      while (!stop) {
        try {
          const actions = await coronerTick({ me: account, call, dryRun, log: print });
          for (const a of actions) print(`${a.kind} ${a.target}: ${a.outcome}${a.nearTx ? `  ${nearTxUrl(a.nearTx)}` : ""}`);
        } catch (e) {
          console.error(`[${stamp()}]${tag} pass failed: ${(e as Error).message}`);
        }
        if (once) break;
        await new Promise((r) => setTimeout(r, interval * 1000));
      }
    }),
  );
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
