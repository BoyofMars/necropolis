/**
 * Deploy the v2 contract to a testnet account that already exists.
 *
 * The code and its `new` call go in ONE transaction. `new` is public, so a
 * contract deployed on its own could be initialised by anyone in between,
 * and they would become its owner.
 *
 *   npx tsx scripts/deploy-v2.ts --account necropolis-v2.testnet          # dry run: checks and shows the plan
 *   npx tsx scripts/deploy-v2.ts --account necropolis-v2.testnet --yes    # deploys
 *
 * Options (all but --account have defaults):
 *   --account <id>         target account, or V2_CONTRACT_ID. Testnet only. It must exist, hold enough
 *                          NEAR, and have its full-access key in ~/.near-credentials/testnet/<id>.json
 *                          (near-cli's legacy keychain). This script never creates or funds accounts.
 *   --wasm <path>          default: $CARGO_TARGET_DIR/near/necropolis.wasm, else ../contract/target/near/necropolis.wasm
 *                          (build with `cargo near build non-reproducible-wasm --no-abi` in contract/)
 *   --owner <id>           default: the account itself, like v1 before its lock
 *   --coroner <id>         repeatable. Default: SEXTON_NEAR_ACCOUNT, else necropolis-sexton.testnet
 *   --quorum <n>           also set the coroner quorum (n of the coroners, reports within 600 s)
 *   --stable <mint:dec>    repeatable. Default: the stablecoins v1 allowlists (tUSDC for the $NGMI pool)
 *   --nft-base-uri <url>   default: $NEXT_PUBLIC_SITE_URL/api/grave, else v1's
 *
 * After the deploy it allowlists the stablecoins (if the owner is the account),
 * derives the Solana devnet and Base Sepolia ossuaries, and reads the result back.
 * Keys are never printed.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Account, actions, baseEncode, type KeyPairString } from "near-api-js";

const RPC = process.env.NEAR_RPC_URL ?? "https://rpc.testnet.fastnear.com";
const EXPLORER = "https://testnet.nearblocks.io/txns/";
const V1 = "necropolis.testnet";
const MPC_SIGNER = process.env.NEXT_PUBLIC_MPC_SIGNER ?? "v1.signer-prod.testnet";
const YOCTO_PER_BYTE = 10n ** 19n; // NEAR's storage price: 1 NEAR per 100 kB
const NEAR = 10n ** 24n;
/** room for the contract's own state at init, and gas for the follow-up calls */
const HEADROOM_BYTES = 20_000n;
const GAS_RESERVE = NEAR / 2n;
const TGAS = 10n ** 12n;
const EMPTY_CODE = "11111111111111111111111111111111";

const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const many = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []));

async function rpc<T>(method: string, params: Record<string, unknown>): Promise<T | null> {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: T; error?: { cause?: { name?: string } } };
  if (j.result) return j.result;
  if (j.error?.cause?.name === "UNKNOWN_ACCOUNT") return null;
  throw new Error(`RPC error: ${JSON.stringify(j.error)}`);
}

interface AccountView {
  amount: string;
  locked: string;
  storage_usage: number;
  code_hash: string;
}
const viewAccount = (id: string) => rpc<AccountView>("query", { request_type: "view_account", finality: "final", account_id: id });

async function view<T>(contract: string, method: string, args: object = {}): Promise<T> {
  const r = await rpc<{ result?: number[]; error?: string }>("query", {
    request_type: "call_function",
    finality: "final",
    account_id: contract,
    method_name: method,
    args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
  });
  if (!r) throw new Error(`${contract} does not exist`);
  if (!r.result) throw new Error(`${contract}.${method}: ${r.error ?? "no result"}`);
  return JSON.parse(Buffer.from(r.result).toString()) as T;
}

/** Views read the final block, a few blocks behind a transaction that just executed. */
async function untilFinal<T>(read: () => Promise<T>, done: (v: T) => boolean = () => true): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      const v = await read();
      if (done(v) || i >= 15) return v;
    } catch (e) {
      if (i >= 15) throw e;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

const near = (yocto: bigint) => `${(Number(yocto / 10n ** 20n) / 10_000).toFixed(4)} NEAR`;
const txUrl = (r: unknown) => {
  const o = r as { transaction?: { hash?: string }; transaction_outcome?: { id?: string } };
  return `${EXPLORER}${o.transaction?.hash ?? o.transaction_outcome?.id ?? "?"}`;
};

function wasmPath(): string {
  const given = opt("wasm");
  if (given) return resolve(given);
  const fromTarget = process.env.CARGO_TARGET_DIR && join(process.env.CARGO_TARGET_DIR, "near", "necropolis.wasm");
  if (fromTarget && existsSync(fromTarget)) return fromTarget;
  return resolve("../contract/target/near/necropolis.wasm");
}

async function main() {
  const go = argv.includes("--yes");
  const id = opt("account") ?? process.env.V2_CONTRACT_ID;
  if (!id) throw new Error("Name the account: --account <id> (or V2_CONTRACT_ID).");
  if (!id.endsWith(".testnet")) throw new Error(`${id} is not a testnet account. This script deploys to testnet only.`);

  const owner = opt("owner") ?? id;
  const coroners = many("coroner");
  if (coroners.length === 0) coroners.push(process.env.SEXTON_NEAR_ACCOUNT ?? "necropolis-sexton.testnet");
  const quorum = opt("quorum") ? Number(opt("quorum")) : null;
  const v1 = await view<{ nft_base_uri: string | null }>(V1, "get_config");
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  const nftBaseUri = opt("nft-base-uri") ?? (site ? `${site.replace(/\/$/, "")}/api/grave` : v1.nft_base_uri);
  const stables = many("stable").length
    ? many("stable").map((s) => {
        const [mint, decimals] = s.split(":");
        return { mint, decimals: Number(decimals) };
      })
    : (await view<{ stable_mints: { mint: string; decimals: number }[] }>(V1, "get_market_config")).stable_mints;

  const problems: string[] = [];
  if (id === V1) problems.push(`${id} is the v1 contract.`);
  // The sexton signs every coroner and relayer call: as a contract, its NEAR would be locked in code storage.
  if (coroners.includes(id) || id === process.env.SEXTON_NEAR_ACCOUNT) problems.push(`${id} is a coroner. Deploy to an account of its own.`);
  if (quorum !== null && !(Number.isInteger(quorum) && quorum >= 1 && quorum <= coroners.length)) {
    problems.push(`--quorum must be between 1 and the number of coroners (${coroners.length}).`);
  }
  if (quorum !== null && owner !== id) problems.push("--quorum needs the owner to be the account itself, which signs set_quorum.");

  // The code
  const path = wasmPath();
  if (!existsSync(path)) throw new Error(`No wasm at ${path}. Build it: cd contract && cargo near build non-reproducible-wasm --no-abi`);
  const code = readFileSync(path);
  const sha = createHash("sha256").update(code).digest("hex");

  // The account
  const acc = await viewAccount(id);
  console.log(`Account:     ${id}`);
  if (!acc) {
    problems.push(
      `${id} does not exist. Create and fund it first (this script won't), e.g. with near-cli:\n` +
        `    near account create-account sponsor-by-faucet-service ${id} autogenerate-new-keypair save-to-legacy-keychain network-config testnet create`,
    );
  }
  // An account already running this exact code, initialised by this script, only needs steps 2 and 3.
  let deployed = false;
  if (acc && acc.code_hash !== EMPTY_CODE) {
    const running = await view<{ owner_id: string; mpc_signer: string }>(id, "get_config").catch(() => null);
    if (!running) {
      console.log(`Code:        ${acc.code_hash} (uninitialised; it will be replaced)`);
    } else if (acc.code_hash === baseEncode(createHash("sha256").update(code).digest()) && running.owner_id === owner && running.mpc_signer === MPC_SIGNER) {
      deployed = true;
      console.log(`Code:        ${acc.code_hash} (this wasm, initialised: only steps 2 and 3 remain)`);
    } else {
      problems.push(`${id} already runs an initialised contract (code ${acc.code_hash}). Not redeploying.`);
    }
  }
  if (acc) {
    const have = BigInt(acc.amount);
    const need = (BigInt(acc.storage_usage) + (deployed ? 0n : BigInt(code.length)) + HEADROOM_BYTES) * YOCTO_PER_BYTE + GAS_RESERVE;
    console.log(`Balance:     ${near(have)} (needs at least ${near(need)}: code storage, state headroom and gas)`);
    if (have < need) problems.push(`${id} holds ${near(have)}; it needs at least ${near(need)}.`);
  }

  // The key
  const credPath = join(homedir(), ".near-credentials", "testnet", `${id}.json`);
  let privateKey: string | null = null;
  if (!existsSync(credPath)) {
    problems.push(`No key for ${id} at ${credPath}.`);
  } else {
    const cred = JSON.parse(readFileSync(credPath, "utf8")) as { public_key: string; private_key: string };
    const keys = acc
      ? ((await rpc<{ keys: { public_key: string; access_key: { permission: unknown } }[] }>("query", {
          request_type: "view_access_key_list",
          finality: "final",
          account_id: id,
        }))?.keys ?? [])
      : [];
    const k = keys.find((x) => x.public_key === cred.public_key);
    if (acc && !k) problems.push(`The key in ${credPath} is not on ${id}.`);
    else if (k && k.access_key.permission !== "FullAccess") problems.push(`The key in ${credPath} is not a full-access key.`);
    else privateKey = cred.private_key;
    console.log(`Key:         ${credPath} (${k ? "on the account, full access" : "not checked"})`);
  }

  // The others
  for (const a of [...new Set([owner, ...coroners, MPC_SIGNER])]) {
    if (a !== id && !(await viewAccount(a))) problems.push(`${a} does not exist.`);
  }

  const init = { owner_id: owner, mpc_signer: MPC_SIGNER, network: "testnet", coroners, nft_base_uri: nftBaseUri };
  console.log(`Wasm:        ${path}`);
  console.log(`             ${code.length.toLocaleString()} bytes, ${near(BigInt(code.length) * YOCTO_PER_BYTE)} of storage, sha256 ${sha}`);
  console.log(`\nPlan:`);
  console.log(
    deployed
      ? `  1. (done: ${id} already runs this code)`
      : `  1. one transaction to ${id}: deploy the code, then new(${JSON.stringify(init)})${quorum ? `, then set_quorum(${quorum} of ${coroners.length}, 600 s)` : ""}`,
  );
  console.log(
    owner === id
      ? `  2. set_market_config: the testnet defaults (every venue, Pyth SOL/USD) plus stablecoins ${stables.map((s) => `${s.mint}:${s.decimals}`).join(", ") || "none"}`
      : `  2. (skipped: the owner ${owner} must call set_market_config to allowlist stablecoins)`,
  );
  console.log(`  3. prepare_ossuary for sol-devnet and base-sepolia (permissionless)`);

  if (problems.length) {
    console.log(`\nNot ready:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }
  if (!go) {
    console.log("\nDry run: everything checks out. Re-run with --yes to deploy.");
    return;
  }

  const account = new Account(id, RPC, privateKey as KeyPairString);
  const deploy = [
    actions.deployContract(code),
    actions.functionCall("new", init, 50n * TGAS, 0n),
    ...(quorum ? [actions.functionCall("set_quorum", { quorum: { min_coroners: quorum, max_report_age_secs: 600 } }, 20n * TGAS, 0n)] : []),
  ];
  if (!deployed) {
    console.log(`\n1. Deployed and initialised: ${txUrl(await account.signAndSendTransaction({ receiverId: id, actions: deploy }))}`);
  } else if (quorum) {
    console.log(`\n1. Quorum set: ${txUrl(await account.signAndSendTransaction({ receiverId: id, actions: deploy.slice(2) }))}`);
  }

  if (owner === id && stables.length) {
    const defaults = await untilFinal(() => view<{ venues: unknown[]; stable_mints: unknown[]; sol_usd: unknown }>(id, "get_market_config"));
    const config = { ...defaults, stable_mints: stables };
    const r = await account.signAndSendTransaction({ receiverId: id, actions: [actions.functionCall("set_market_config", { config }, 30n * TGAS, 0n)] });
    console.log(`2. Stablecoins allowlisted: ${txUrl(r)}`);
  }

  const ossuaries = ["sol-devnet", "base-sepolia"].map((chain) => actions.functionCall("prepare_ossuary", { chain }, 60n * TGAS, 0n));
  console.log(`3. Ossuaries requested: ${txUrl(await account.signAndSendTransaction({ receiverId: id, actions: ossuaries }))}`);

  const ossuary = (chain: string) => untilFinal(() => view<string | null>(id, "get_ossuary", { chain }), (a) => a !== null);
  const [config, readCoroners, readQuorum, market, sol, base] = await Promise.all([
    view<{ owner_id: string; mpc_signer: string }>(id, "get_config"),
    view<string[]>(id, "get_coroners"),
    view<{ min_coroners: number; max_report_age_secs: number }>(id, "get_quorum"),
    untilFinal(() => view<{ venues: { venue: string }[]; stable_mints: { mint: string }[] }>(id, "get_market_config"), (m) => m.stable_mints.length === stables.length),
    ossuary("sol-devnet"),
    ossuary("base-sepolia"),
  ]);
  console.log(`\nOn chain: owner ${config.owner_id}, MPC ${config.mpc_signer}, coroners ${readCoroners.join(", ")}`);
  console.log(`          quorum ${readQuorum.min_coroners} (${readQuorum.max_report_age_secs} s), venues ${market.venues.map((v) => v.venue).join(", ")}`);
  console.log(`          stablecoins ${market.stable_mints.map((s) => s.mint).join(", ") || "none"}`);
  console.log(`          ossuary sol-devnet: ${sol ?? "pending"}`);
  console.log(`          ossuary base-sepolia: ${base ?? "pending"}`);
  console.log(`\nFor a v2 build of the web app: NEXT_PUBLIC_CONTRACT_ID=${id} (with NEXT_PUBLIC_NETWORK=testnet).`);
  console.log(`The sexton (${coroners[0]}) is a coroner on both contracts; it needs no change.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
