# Evaluating Necropolis (for coding agents)

Necropolis is a NEAR contract (`contract/`, Rust, near-sdk 5.30) and a Next.js 16 app (`web/`), live on NEAR testnet at https://necropolis.wtf. This is the fast path for Claude Code, Codex and other reviewers. Everything here runs from a fresh clone **without keys** and **writes nothing to any chain**.

## Five-minute check

Requirements: Rust (stable, ≥ 1.95) and Node ≥ 20.9 (CI uses 22).

```bash
# 1. Contract: 58 unit tests, incl. three live MPC attestation vectors and the sale-mid-payout cases
cd contract && cargo test --lib

# 2. App: typecheck, lint, 105 unit tests (death model, rite, derivation, simulation, signed-message formats, NEP-413, cash-out sizing, 1Click quote signatures, the cash-out relay guard, NEAR AI proofs, logo-proxy fences, MPC read anchors, share tags, the v2 judge desk's log reading)
cd ../web && npm ci --legacy-peer-deps && npm run typecheck && npm run lint && npm test

# 3. Live state: re-checks every testnet claim in the README from public RPCs only
npm run verify          # expect "11/11 claims hold" for v1, then v2's own score (v2 isn't locked: that line is a note)

# 4. Optional: production build; the app runs read-only without keys
cp .env.example .env.local && npm run build
```

Last run from a fresh clone on 2026-11-13, all passing:

| Step | Result |
|---|---|
| `cargo test --lib` | `test result: ok. 58 passed` (first build ≈ 5 min) |
| `npm ci --legacy-peer-deps` | ok |
| `npm run typecheck`, `npm run lint` | clean |
| `npm test` | `Tests 86 passed (86)`, 13 files |
| `npm run verify` | `11/11 claims hold.` |
| `npx playwright test --list` | 9 tests in 2 files (desktop + mobile smoke) |
| `npm run build` | ok |

CI runs steps 1–3 on every push: [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

The unit tests call internal functions, so they skip the cross-contract promise chain a burial goes through. CI's `sandbox` job covers that chain. It runs [`integration/`](integration/README.md): the compiled contract in a local NEAR node (near-workspaces), against a stand-in MPC signer that answers `derived_public_key`, `verify_foreign_transaction` and `sign` the way an honest network would. It takes three tests through the real promises:

- the full ritual: bury, then rise, then raise, then claim
- forged deposits, which mint nothing
- a sale in the middle of a payout

The sandbox runs on Linux and macOS. The commands are in `integration/README.md`.

## Try the product (a browser, no wallet)

1. Open https://necropolis.wtf → **Connect** → **Use a throwaway wallet** (a Solana devnet key kept in the browser; the relayer pays every fee).
2. `/bury` → **Claim test bags** (they show up within seconds) → pick a dead bag → **Review burial** → **Sign and bury**.
3. Watch Solana finality and NEAR MPC verification; the grave is minted on NEAR testnet in about 20 s. Its page shows its keyless account `g<id>.necropolis.testnet` and its $BONES.
4. `/crypt/<id>` opens only for the holder (signed message); `/verify` re-checks everything above live.

## Where the claims live

| Claim | Code | Live check |
|---|---|---|
| Burials are verified by NEAR MPC reading the origin chain | `contract/src/foreign.rs`, `contract/src/lib.rs` (`bury` and its MPC callback) | `npm run verify` → deposits |
| Vaults are MPC addresses only the contract can sign for | `web/src/core/derivation.ts` | `npm run verify` → vaults, ossuary |
| Each grave NFT controls a keyless NEAR account | `contract/src/accounts.rs` | `npm run verify` → accounts |
| $BONES: mint on burial, burn on rising, record-date split, no setters | `contract/src/bones.rs` | `npm run verify` → supply, rules; `get_bones_log` |
| Markets read by NEAR MPC, not reported | `contract/src/market.rs` | `npm run verify` → markets |
| Payouts built in-contract and signed by MPC | `contract/src/solana.rs`, `contract/src/evm.rs` | `npm run verify` → raises |
| Owners act by wallet signature (ed25519 / EIP-191), with nonces | `contract/src/auth.rs` | refused replays in `web/testnet-refused.json` |
| Attacks the contract refuses | `web/scripts/e2e-accounts.ts` | `web/testnet-refused.json` (tx hashes, re-read on an archival node by `/verify`) |
| Holder-only crypt, NEP-413 for NEAR accounts | `web/src/app/api/crypt/route.ts`, `web/src/server/nep413.ts` | `web/src/core/__tests__/nep413.test.ts` |
| Nobody can change the contract: no access keys, and its owner is itself | `web/scripts/lock-contract.ts` | `npm run verify` → lock; DeleteKey tx `BGqCS9F98vw8BzBfBxdy2asoB4Bpt6TSzmiBF9QdBkUB` |

Test names worth reading (`contract/src/tests.rs`): `a_sale_in_the_middle_of_a_payout_pays_the_buyer`, `a_claim_made_before_the_sale_stays_with_the_seller`, `bones_rules_are_readable_and_every_mint_and_burn_is_logged`, `matches_live_mpc_base_sepolia_vector`, `matches_live_mpc_solana_devnet_vector`, `matches_live_mpc_four_account_market_vector`. In `integration/tests/ritual.rs`: `the_full_ritual_bury_rise_raise_and_claim`, `a_deposit_the_chain_does_not_hold_mints_nothing`, `a_sale_in_the_middle_of_a_payout_pays_the_buyer`.

## What can't be checked from a clone, and what's simulated

- **Burials from a clone** need the relayer's keys (`web/.env.local`, not in the repo). The live app runs one for anyone (above), and the README's [live runs](README.md#proof-it-works-live-runs-on-testnet) link every transaction.
- **Testnet market data** is mostly simulated (devnet tokens have no markets), and the rite's timers are compressed to minutes. $NGMI's market is a real Raydium devnet pool read by NEAR MPC. Full list: the README's [What is real and what is simulated](README.md#what-is-real-and-what-is-simulated-testnet) and [Honest limits](README.md#honest-limits).

## Live

- App: https://necropolis.wtf (testnet). Judge desk: `/verify`.
- Demo video: https://x.com/theboyofmars/status/2121242115124392330
- Contract: `necropolis.testnet` (locked, 0 access keys). MPC signer: `v1.signer-prod.testnet`.
- Since the hackathon: a v2 contract on the `v2` branch (more markets read by NEAR MPC, a coroner quorum, NEAR-coin burials by `ft_transfer_call`, raises into a signed one-time recipient), running on NEAR testnet as `necropolis-v2.testnet` with four coroners, three required, and the review's fixes. Five plots have risen on it; it is not locked and not used by the production app. This file covers the judged build; `/verify` and `npm run verify` also check v2's claims, scored apart ([`web/src/core/verify-v2.ts`](web/src/core/verify-v2.ts), with the rising transactions in [`web/testnet-v2-risings.json`](web/testnet-v2-risings.json)). See the README's [Since the hackathon](README.md#since-the-hackathon).
