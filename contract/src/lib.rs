//! # Necropolis
//!
//! A cross-chain graveyard for dead memecoins.
//!
//! * **Bury** â€” a holder sends a dead token to a *grave address* on its native
//!   chain (Solana or Base). The address is derived from this contract via NEAR
//!   Chain Signatures, so only this contract can ever sign for it. No bridge.
//! * **Verify** â€” the NEAR MPC network independently reads the deposit on the
//!   origin chain (`verify_foreign_transaction`) and the contract mints a grave
//!   (NEP-171) only if the MPC attestation matches the claimed deposit exactly.
//! * **Rite** â€” coroners report vital signs, combined across a quorum of
//!   them; the contract decides, from terms frozen when the plot opened,
//!   whether a token stirs, falls back or rises.
//! * **Raise** â€” once risen, the contract builds the payout transaction itself
//!   and has the MPC network sign it: 80% back to the owner, 20% tithe to the
//!   ossuary, which is shared by every other grave in the cemetery.
//! * **NEAR coins** â€” a NEP-141 token is buried with `ft_transfer_call` and
//!   paid out with `ft_transfer`, no MPC needed (see `near.rs`).

use near_sdk::json_types::{U64, U128};
use near_sdk::serde_json::{self, Value, json};
use near_sdk::store::{IterableMap, IterableSet, LookupMap, LookupSet, Vector};
use near_sdk::{
    AccountId, BorshStorageKey, Gas, NearToken, PanicOnDefault, Promise, PromiseError, PromiseOrValue, PromiseResult,
    env, near, require,
};

pub mod accounts;
pub mod auth;
pub mod bones;
pub mod events;
pub mod evm;
pub mod foreign;
pub mod market;
pub mod near;
pub mod nft;
pub mod quorum;
pub mod rite;
pub mod solana;
pub mod types;
pub mod views;

use foreign::{EvmFinality, ExtractedValue, ForeignRequest, SvmFinality};
use types::*;

const GAS_DERIVE: Gas = Gas::from_tgas(10);
const GAS_ON_DERIVED: Gas = Gas::from_tgas(170);
const GAS_VERIFY: Gas = Gas::from_tgas(60);
const GAS_ON_VERIFIED: Gas = Gas::from_tgas(50);
const GAS_ON_OSSUARY: Gas = Gas::from_tgas(10);
const GAS_SIGN: Gas = Gas::from_tgas(60);
const GAS_ON_SIGNED: Gas = Gas::from_tgas(25);
const GAS_ON_MARKET: Gas = Gas::from_tgas(60);

// MPC-read markets live in their own storage keys (not in `Contract`), so this
// upgrade needs no state migration.
const MARKET_CONFIG_KEY: &[u8] = b"mkt:cfg";
fn binding_key(plot_id: &str) -> Vec<u8> {
    [b"mkt:bind:".as_slice(), plot_id.as_bytes()].concat()
}
fn reading_key(plot_id: &str) -> Vec<u8> {
    [b"mkt:read:".as_slice(), plot_id.as_bytes()].concat()
}
// The coroner quorum, likewise.
const QUORUM_KEY: &[u8] = b"vit:cfg";
/// Account ids never contain '/', so (plot, coroner) pairs map to distinct keys.
fn report_key(plot_id: &str, coroner: &AccountId) -> Vec<u8> {
    format!("vit:rep:{}/{}", plot_id, coroner).into_bytes()
}
/// Grave paths and account ids never contain '#'.
fn appraisal_key(path: &str, coroner: &AccountId) -> Vec<u8> {
    format!("apr:{}#{}", path, coroner).into_bytes()
}
/// The burials a coroner has appraisals waiting for. Grave paths start with
/// "bag/", so this never meets an appraisal key.
fn appraisal_index_key(coroner: &AccountId) -> Vec<u8> {
    format!("apr:idx:{}", coroner).into_bytes()
}
/// Bumped whenever the owner changes the coroners or the quorum. Reports and
/// appraisals count only under the coroner set they were filed in.
const EPOCH_KEY: &[u8] = b"vit:epoch";
const DEFAULT_REPORT_AGE_SECS: u32 = 600;
const MAX_REPORT_AGE_SECS: u32 = 3_600;
/// Appraisals one coroner may keep waiting at a time.
const MAX_WAITING_APPRAISALS: usize = 32;
const MAX_SYMBOL: usize = 32;
const MAX_NAME: usize = 64;
const MAX_IMAGE: usize = 512;
const MAX_MODEL_VERSION: usize = 32;
/// No dead memecoin's baseline comes near $1T; a larger one is a lie that
/// would keep its plot from ever rising.
const MAX_BASELINE_USD: u64 = 1_000_000_000_000;
/// Moving a bound plot to another market (other than a bonding curve's own
/// graduation pool) takes a quorum of at least this many coroners.
const MIN_REBIND_QUORUM: u8 = 3;

/// Coroners a quorum of `q` needs: `q = 2f + 1` tolerates `f` liars, and
/// `f` more coroners let it go on while that many stay silent.
fn coroners_for_quorum(q: u8) -> u32 {
    q as u32 + (q as u32).saturating_sub(1) / 2
}
const CANDLE_TOTAL_KEY: &[u8] = b"cdl:total";
fn candle_key(grave_id: u64, mourner: &AccountId) -> Vec<u8> {
    format!("cdl:{}:{}", grave_id, mourner).into_bytes()
}
fn candle_count_key(grave_id: u64) -> Vec<u8> {
    format!("cdl#{}", grave_id).into_bytes()
}
fn raw_get<T: near_sdk::borsh::BorshDeserialize>(key: &[u8]) -> Option<T> {
    env::storage_read(key).and_then(|b| near_sdk::borsh::from_slice(&b).ok())
}
fn raw_set<T: near_sdk::borsh::BorshSerialize>(key: &[u8], v: &T) {
    env::storage_write(key, &near_sdk::borsh::to_vec(v).unwrap());
}
const ONE_YOCTO: NearToken = NearToken::from_yoctonear(1);
const ZERO: NearToken = NearToken::from_yoctonear(0);
const MAX_EPITAPH: usize = 140;

#[near]
#[derive(BorshStorageKey)]
enum Key {
    Coroners,
    Plots,
    Graves,
    GraveByPath,
    Deposits,
    Pending,
    PendingDeposits,
    OwnerGraves,
    PlotGraves,
    Events,
    Claims,
    Payouts,
    Nonces,
    Ossuaries,
    OssuaryNonces,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct Config {
    pub owner_id: AccountId,
    pub mpc_signer: AccountId,
    pub network: Network,
    pub terms: Terms,
    /// share of each grave that goes to the ossuary when its plot rises
    pub tithe_bps: u16,
    /// share of the tithe kept for upkeep (protocol)
    pub upkeep_bps: u16,
    /// minimum death score for a grave to earn ossuary weight
    pub min_death_score: u8,
    pub domain_ecdsa: u64,
    pub domain_eddsa: u64,
    pub domain_foreign: u64,
    pub max_evm_gas_limit: U64,
    pub max_evm_fee_per_gas: U128,
    pub nft_base_uri: Option<String>,
}

#[near(contract_state)]
#[derive(PanicOnDefault)]
pub struct Contract {
    pub(crate) config: Config,
    pub(crate) coroners: IterableSet<AccountId>,
    pub(crate) plots: IterableMap<String, Plot>,
    pub(crate) graves: Vector<Grave>,
    pub(crate) grave_by_path: LookupMap<String, u64>,
    pub(crate) deposits: LookupMap<String, u64>,
    pub(crate) pending: LookupMap<String, PendingBurial>,
    pub(crate) pending_deposits: LookupSet<String>,
    pub(crate) owner_graves: LookupMap<AccountId, Vec<u64>>,
    pub(crate) plot_graves: LookupMap<String, Vec<u64>>,
    pub(crate) events: Vector<ResurrectionEvent>,
    pub(crate) claims: LookupMap<String, U128>,
    pub(crate) payouts: LookupMap<String, SignedPayout>,
    pub(crate) nonces: LookupMap<AccountId, u64>,
    pub(crate) ossuaries: LookupMap<Chain, String>,
    pub(crate) ossuary_nonces: LookupMap<Chain, u64>,
    pub(crate) total_active_weight: u128,
    pub(crate) total_value_buried_e6: u128,
}

pub(crate) fn now_secs() -> u64 {
    env::block_timestamp() / 1_000_000_000
}

/// The longest staleness an owner may allow for the SOL/USD price.
const MAX_PRICE_AGE_SECS: u32 = 3_600;

/// The markets a network starts with. pump.fun, PumpSwap and the Pyth receiver
/// keep their program ids on Solana devnet; Raydium's devnet programs differ.
/// The Pyth SOL/USD push feed has the same feed id on both.
pub(crate) fn default_market_config(network: Network) -> MarketConfig {
    let venue = |venue, program: &str| VenueProgram { venue, program: program.into() };
    let pump = [
        venue(Venue::PumpSwap, "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"),
        venue(Venue::PumpCurve, "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"),
    ];
    let sol_usd = Some(SolUsdFeed {
        receiver: "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ".into(),
        feed_id: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d".into(),
        max_age_secs: 600,
    });
    match network {
        Network::Mainnet => MarketConfig {
            venues: [
                venue(Venue::RaydiumCpmm, "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"),
                venue(Venue::RaydiumAmmV4, "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8"),
            ]
            .into_iter()
            .chain(pump)
            .collect(),
            stable_mints: vec![
                StableMint { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v".into(), decimals: 6 },
                StableMint { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB".into(), decimals: 6 },
            ],
            sol_usd,
        },
        // no stablecoin on devnet until the owner sets one
        Network::Testnet => MarketConfig {
            venues: [
                venue(Venue::RaydiumCpmm, "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"),
                venue(Venue::RaydiumAmmV4, "HWy1jotHpo6UqeQxx49dpYYdQB8wj9Qk9MdxwjLvDHB8"),
            ]
            .into_iter()
            .chain(pump)
            .collect(),
            stable_mints: vec![],
            sol_usd,
        },
    }
}

/// The reader's view of a configured SOL/USD feed. Panics on a malformed one.
fn sol_feed(f: &SolUsdFeed) -> market::SolFeed {
    let feed_id: [u8; 32] = hex::decode(f.feed_id.trim_start_matches("0x"))
        .ok()
        .and_then(|v| v.try_into().ok())
        .unwrap_or_else(|| fail("feed_id must be 32 bytes of hex"));
    let account = market::sponsored_feed_account(&feed_id).unwrap_or_else(|| fail("no sponsored Pyth account for this feed"));
    market::SolFeed { owner: solana::b58(&f.receiver).unwrap_or_else(|e| fail(e)), feed_id, max_age_secs: f.max_age_secs as u64, account }
}

/// A Solana account key in its one base58 spelling.
fn canonical_key(s: &str) -> String {
    solana::to_b58(&solana::b58(s).unwrap_or_else(|e| fail(e)))
}

/// What a quorum of vitals reports agreed on.
pub(crate) struct Agreed {
    /// the combined observation, at the median of the reports' times
    pub observation: Observation,
    /// the reports it was combined from
    pub reports: Vec<VitalsReport>,
}

impl Agreed {
    pub fn counted(&self) -> Vec<CountedReport> {
        self.reports.iter().map(|r| CountedReport { coroner: r.coroner.clone(), t: r.observation.t }).collect()
    }
}

/// Refuse an appraisal that would take unbounded storage or poison a plot.
/// Labels are capped in characters (the app trims them the same way).
fn check_appraisal(a: &Appraisal) {
    let fits = |s: &str, max: usize| s.chars().count() <= max;
    require!(fits(&a.symbol, MAX_SYMBOL), "the symbol is too long");
    require!(fits(&a.name, MAX_NAME), "the name is too long");
    require!(a.image.as_deref().is_none_or(|i| fits(i, MAX_IMAGE)), "the image link is too long");
    require!(fits(&a.model_version, MAX_MODEL_VERSION), "the model version is too long");
    if let Some(b) = &a.plot {
        require!(
            b.baseline_mcap_usd.0 <= MAX_BASELINE_USD && b.peak_daily_volume_usd.0 <= MAX_BASELINE_USD,
            "the plot baseline is out of range"
        );
    }
}

fn fail(msg: &str) -> ! {
    env::panic_str(msg)
}

pub fn plot_id(chain: Chain, token: &str) -> String {
    format!("{}:{}", chain.key(), token)
}

pub fn grave_path(chain: Chain, token: &str, origin_owner: &str, nonce: u32) -> String {
    format!("bag/v1/{}/{}/{}/{}", chain.key(), token, origin_owner, nonce)
}

pub fn ossuary_path(chain: Chain) -> String {
    format!("ossuary/v1/{}", chain.key())
}

/// Canonical token / owner encodings: base58 for Solana, lowercase 0x for EVM,
/// a valid account id for NEAR.
pub fn canonical_address(chain: Chain, s: &str) -> Result<String, &'static str> {
    if chain.is_near() {
        s.parse::<AccountId>().map(|a| a.to_string()).map_err(|_| "invalid NEAR account id")
    } else if chain.is_solana() {
        let k = solana::b58(s)?;
        Ok(solana::to_b58(&k))
    } else {
        Ok(evm::address_hex(&evm::parse_address(s)?))
    }
}

/// Parse an MPC `derived_public_key` response into a chain address.
pub fn address_from_derived_key(chain: Chain, key: &str) -> Result<String, &'static str> {
    if chain.is_solana() {
        let b = key.strip_prefix("ed25519:").ok_or("expected an ed25519 key")?;
        let k = solana::b58(b)?;
        Ok(solana::to_b58(&k))
    } else {
        let b = key.strip_prefix("secp256k1:").ok_or("expected a secp256k1 key")?;
        let v = bs58::decode(b).into_vec().map_err(|_| "invalid base58 key")?;
        let xy: &[u8] = match v.len() {
            64 => &v,
            65 if v[0] == 0x04 => &v[1..],
            _ => return Err("unexpected secp256k1 key length"),
        };
        Ok(evm::address_hex(&evm::address_from_pubkey(xy)))
    }
}

/// Where a payout on `chain` goes by default: the owner's payout address if it
/// is on the grave's own chain family, else the owner's own key on that chain
/// (implicit owners), else nothing (the owner must choose a recipient). On
/// NEAR every owner already has an account: the owner id itself, which for a
/// Solana or EVM wallet is the implicit account of its key.
pub fn default_recipient(g: &Grave, chain: Chain) -> Option<String> {
    if chain.same_family(g.chain) {
        if let Some(p) = &g.payout_to {
            return Some(p.clone());
        }
    }
    if chain.is_near() {
        return Some(g.owner_id.to_string());
    }
    match auth::owner_kind(&g.owner_id) {
        auth::OwnerKind::Ed25519(k) if chain.is_solana() => Some(solana::to_b58(&k)),
        auth::OwnerKind::Evm(a) if !chain.is_solana() => Some(evm::address_hex(&a)),
        _ => None,
    }
}

fn hex32(s: &str) -> Result<[u8; 32], &'static str> {
    let v = hex::decode(s.trim_start_matches("0x").to_ascii_lowercase()).map_err(|_| "invalid hex")?;
    v.try_into().map_err(|_| "expected 32 bytes")
}

pub(crate) fn evm_log_from_arg(a: &EvmLogArg) -> Result<foreign::EvmLog, &'static str> {
    let mut topics = Vec::with_capacity(a.topics.len());
    for t in &a.topics {
        topics.push(hex32(t)?);
    }
    Ok(foreign::EvmLog {
        removed: a.removed,
        log_index: a.log_index.0,
        transaction_index: a.transaction_index.0,
        transaction_hash: hex32(&a.transaction_hash)?,
        block_hash: hex32(&a.block_hash)?,
        block_number: a.block_number.0,
        address: evm::parse_address(&a.address)?,
        data: a.data.clone(),
        topics,
    })
}

#[near]
impl Contract {
    #[init]
    pub fn new(
        owner_id: AccountId,
        mpc_signer: AccountId,
        network: Network,
        coroners: Vec<AccountId>,
        nft_base_uri: Option<String>,
    ) -> Self {
        let terms = match network {
            Network::Testnet => Terms::testnet(),
            Network::Mainnet => Terms::mainnet(),
        };
        let mut c = Self {
            config: Config {
                owner_id,
                mpc_signer,
                network,
                terms,
                tithe_bps: 2_000,
                upkeep_bps: 1_000,
                min_death_score: 60,
                domain_ecdsa: 0,
                domain_eddsa: 1,
                domain_foreign: 3,
                max_evm_gas_limit: U64(200_000),
                max_evm_fee_per_gas: U128(100_000_000_000),
                nft_base_uri,
            },
            coroners: IterableSet::new(Key::Coroners),
            plots: IterableMap::new(Key::Plots),
            graves: Vector::new(Key::Graves),
            grave_by_path: LookupMap::new(Key::GraveByPath),
            deposits: LookupMap::new(Key::Deposits),
            pending: LookupMap::new(Key::Pending),
            pending_deposits: LookupSet::new(Key::PendingDeposits),
            owner_graves: LookupMap::new(Key::OwnerGraves),
            plot_graves: LookupMap::new(Key::PlotGraves),
            events: Vector::new(Key::Events),
            claims: LookupMap::new(Key::Claims),
            payouts: LookupMap::new(Key::Payouts),
            nonces: LookupMap::new(Key::Nonces),
            ossuaries: LookupMap::new(Key::Ossuaries),
            ossuary_nonces: LookupMap::new(Key::OssuaryNonces),
            total_active_weight: 0,
            total_value_buried_e6: 0,
        };
        for a in coroners {
            c.coroners.insert(a);
        }
        c
    }

    // ------------------------------------------------------------------ admin

    /// Reports and appraisals already waiting stop counting: they were filed
    /// under the old coroner set.
    pub fn add_coroner(&mut self, account_id: AccountId) {
        self.assert_owner();
        if self.coroners.insert(account_id) {
            self.next_coroner_epoch();
        }
    }

    /// The coroner's waiting appraisals are deleted; its waiting vitals
    /// reports stop counting and anyone can delete them (`prune_vitals_report`).
    pub fn remove_coroner(&mut self, account_id: AccountId) {
        self.assert_owner();
        if self.coroners.remove(&account_id) {
            let q = self.quorum().min_coroners;
            require!(self.coroners.len() >= q as u32, "the quorum needs more coroners than would remain");
            require!(
                self.coroners.len() >= coroners_for_quorum(q),
                "too few coroners for this quorum would remain: add one before removing this one"
            );
            self.next_coroner_epoch();
            self.delete_appraisals_of(&account_id);
        }
    }

    /// How many coroners must report the same moment before the rite moves.
    /// Owner only (frozen once the contract is locked). A quorum of `2f + 1`
    /// tolerates `f` lying coroners and needs `f` spare ones, so silent
    /// coroners can't stop it; two is refused, since either coroner could
    /// veto the other. Reports count together only within half the rite's
    /// longest gap, so a reading can't stand in for one taken much later.
    pub fn set_quorum(&mut self, quorum: Quorum) {
        self.assert_owner();
        let (q, n) = (quorum.min_coroners, self.coroners.len());
        require!(q >= 1, "the quorum is at least one coroner");
        require!(q as u32 <= n, "the quorum cannot exceed the number of coroners");
        require!(q != 2, "a quorum of two lets either coroner veto every reading: use one, or three of at least four");
        require!(
            n >= coroners_for_quorum(q),
            "too few coroners for this quorum: a quorum of q needs q + (q - 1) / 2 coroners, so that silent ones can't stop the rite"
        );
        require!(
            (1..=MAX_REPORT_AGE_SECS).contains(&quorum.max_report_age_secs),
            "max_report_age_secs must be between 1 and 3600"
        );
        require!(
            quorum.max_report_age_secs as u64 * 2 <= self.config.terms.max_gap_secs.0,
            "the report window must stay well inside the rite's gap: at most half of max_gap_secs"
        );
        raw_set(QUORUM_KEY, &quorum);
        self.next_coroner_epoch();
        events::emit("quorum_set", json!(quorum));
    }

    /// Delete a vitals report that can no longer count: its coroner was
    /// removed, or it was filed under an earlier coroner set. Anyone may call
    /// this; it only frees storage. Returns whether a report was deleted.
    pub fn prune_vitals_report(&mut self, plot_id: String, coroner: AccountId) -> bool {
        let key = report_key(&plot_id, &coroner);
        let dead = match raw_get::<StoredReport>(&key) {
            Some(r) => !self.coroners.contains(&coroner) || r.epoch != self.coroner_epoch(),
            // a report in an older format, or none
            None => env::storage_has_key(&key),
        };
        if dead {
            env::storage_remove(&key);
        }
        dead
    }

    pub fn set_nft_base_uri(&mut self, base_uri: Option<String>) {
        self.assert_owner();
        self.config.nft_base_uri = base_uri;
    }

    /// Derive and store the ossuary address for a chain. Permissionless and
    /// idempotent: the address is a pure function of (contract, path).
    pub fn prepare_ossuary(&mut self, chain: Chain) -> Promise {
        require!(!chain.is_near(), "NEAR coins need no ossuary address: this contract holds them");
        self.assert_chain(chain);
        let domain = self.domain_for(chain);
        let args = json!({
            "path": ossuary_path(chain),
            "predecessor": env::current_account_id(),
            "domain_id": domain,
        });
        Promise::new(self.config.mpc_signer.clone())
            .function_call("derived_public_key", args.to_string().into_bytes(), ZERO, GAS_DERIVE)
            .then(Self::ext(env::current_account_id()).with_static_gas(GAS_ON_OSSUARY).on_ossuary(chain))
    }

    #[private]
    pub fn on_ossuary(&mut self, chain: Chain, #[callback_result] key: Result<String, PromiseError>) -> Option<String> {
        let key = key.ok()?;
        let addr = address_from_derived_key(chain, &key).ok()?;
        self.ossuaries.insert(chain, addr.clone());
        events::emit("ossuary_ready", json!({ "chain": chain, "address": addr }));
        Some(addr)
    }

    // ----------------------------------------------------------------- burial

    /// Register a burial. Called by a coroner (who appraises the grave) after
    /// the holder has sent tokens to the grave address. The deposit itself is
    /// verified by the NEAR MPC network before any grave is minted.
    ///
    /// The grave is appraised by the quorum: the caller's appraisal is
    /// combined with the recent ones other coroners gave through `appraise`
    /// (see `quorum.rs`). Until enough coroners have appraised it, the
    /// caller's appraisal waits, nothing is registered and this returns
    /// `null`; any coroner may call `bury` again with the same burial to
    /// complete it.
    pub fn bury(&mut self, args: BuryArgs) -> PromiseOrValue<Option<u64>> {
        self.assert_coroner();
        require!(!args.chain.is_near(), "NEAR coins are buried with ft_transfer_call (see appraise_near)");
        self.assert_chain(args.chain);
        let chain = args.chain;
        let token = canonical_address(chain, &args.token).unwrap_or_else(|e| fail(e));
        let origin = canonical_address(chain, &args.origin_owner).unwrap_or_else(|e| fail(e));
        if let Some(e) = &args.epitaph {
            require!(e.chars().count() <= MAX_EPITAPH, "epitaph is too long");
        }
        let path = grave_path(chain, &token, &origin, args.nonce);
        require!(
            !self.grave_by_path.contains_key(&path) && !self.pending.contains_key(&path),
            "this grave address is already registered"
        );
        let deposit_key = match &args.deposit {
            DepositProof::Solana { tx_signature, .. } => format!("{}:{}", chain.key(), tx_signature),
            DepositProof::Evm { log } => {
                format!("{}:{}:{}", chain.key(), log.transaction_hash.to_ascii_lowercase(), log.log_index.0)
            }
            DepositProof::Near { .. } => fail("deposit proof does not match the chain"),
        };
        require!(
            !self.deposits.contains_key(&deposit_key) && !self.pending_deposits.contains(&deposit_key),
            "this deposit has already been used for a burial"
        );
        match (&args.deposit, chain.is_solana()) {
            (DepositProof::Solana { .. }, true) | (DepositProof::Evm { .. }, false) => {}
            _ => fail("deposit proof does not match the chain"),
        }
        let opens_plot = !self.plots.contains_key(&plot_id(chain, &token));
        if opens_plot {
            require!(args.appraisal.plot.is_some(), "the first burial of a token must include a plot baseline");
        }
        let Some(appraisal) = self.agree_appraisal(&path, args.appraisal.clone(), opens_plot) else {
            return PromiseOrValue::Value(None);
        };
        let mut args = args;
        args.token = token;
        args.origin_owner = origin;
        args.appraisal = appraisal;
        self.pending_deposits.insert(deposit_key.clone());
        self.pending.insert(
            path.clone(),
            PendingBurial {
                args,
                path: path.clone(),
                deposit_key,
                grave_address: None,
                amount: None,
                expected_hash: None,
                token_program: None,
            },
        );
        let domain = self.domain_for(chain);
        let derive = json!({ "path": path, "predecessor": env::current_account_id(), "domain_id": domain });
        Promise::new(self.config.mpc_signer.clone())
            .function_call("derived_public_key", derive.to_string().into_bytes(), ZERO, GAS_DERIVE)
            .then(Self::ext(env::current_account_id()).with_static_gas(GAS_ON_DERIVED).on_grave_address(path))
            .into()
    }

    /// Appraise a burial without registering it: the appraisal waits for a
    /// coroner's `bury` of the same burial to complete the quorum.
    pub fn appraise(&mut self, chain: Chain, token: String, origin_owner: String, nonce: u32, appraisal: Appraisal) {
        self.assert_coroner();
        require!(!chain.is_near(), "NEAR burials are appraised with appraise_near, which names the amount");
        self.assert_chain(chain);
        let token = canonical_address(chain, &token).unwrap_or_else(|e| fail(e));
        let origin = canonical_address(chain, &origin_owner).unwrap_or_else(|e| fail(e));
        self.record_appraisal(&grave_path(chain, &token, &origin, nonce), appraisal);
    }

    #[private]
    pub fn on_grave_address(
        &mut self,
        path: String,
        #[callback_result] key: Result<String, PromiseError>,
    ) -> PromiseOrValue<Option<u64>> {
        let Some(mut p) = self.pending.get(&path).cloned() else {
            return PromiseOrValue::Value(None);
        };
        let key = match key {
            Ok(k) => k,
            Err(_) => {
                self.abort_pending(&path, "the MPC network did not return the grave address");
                return PromiseOrValue::Value(None);
            }
        };
        match self.prepare_verification(&mut p, &key) {
            Ok((req, expected)) => {
                let args = foreign::verify_args_json(&req, &expected, self.config.domain_foreign);
                self.pending.insert(path.clone(), p);
                PromiseOrValue::Promise(
                    Promise::new(self.config.mpc_signer.clone())
                        .function_call("verify_foreign_transaction", args.into_bytes(), ONE_YOCTO, GAS_VERIFY)
                        .then(
                            Self::ext(env::current_account_id())
                                .with_static_gas(GAS_ON_VERIFIED)
                                .on_deposit_verified(path),
                        ),
                )
            }
            Err(e) => {
                self.abort_pending(&path, e);
                PromiseOrValue::Value(None)
            }
        }
    }

    #[private]
    pub fn on_deposit_verified(
        &mut self,
        path: String,
        #[callback_result] response: Result<Value, PromiseError>,
    ) -> Option<u64> {
        let p = self.pending.get(&path).cloned()?;
        let expected = p.expected_hash.clone().unwrap_or_default();
        let ok = match &response {
            Ok(v) => v
                .get("payload_hash")
                .and_then(|h| h.as_str())
                .map(|h| h.trim_start_matches("0x").eq_ignore_ascii_case(&expected))
                .unwrap_or(false),
            Err(_) => false,
        };
        if !ok {
            self.abort_pending(&path, "the MPC network could not verify this deposit");
            return None;
        }
        self.pending.remove(&path);
        self.pending_deposits.remove(&p.deposit_key);
        Some(self.inter(p))
    }

    // ------------------------------------------------------------------- rite

    /// Report vital signs for a plot. Once enough coroners have reported the
    /// same moment (`get_quorum`), the contract combines their reports and
    /// applies the rite; until then the report waits and the plot's state is
    /// returned unchanged.
    pub fn observe(&mut self, plot_id: String, observation: Observation) -> PlotState {
        self.assert_coroner();
        require!(
            raw_get::<PoolBinding>(&binding_key(&plot_id)).is_none(),
            "this plot's market is read by the MPC network: use observe_market"
        );
        match self.agree(&plot_id, observation, None) {
            Some(a) => {
                let majority = self.majority_passes(&plot_id, &a.reports, None);
                self.spend_reports(&plot_id, &a.counted());
                self.apply_observation(plot_id, a.observation, majority)
            }
            None => self.plots.get(&plot_id).map(|p| p.state.clone()).unwrap_or_else(|| fail("plot not found")),
        }
    }

    /// Report vital signs for a plot without running the rite: the report
    /// waits for another coroner's `observe` or `observe_market` to complete
    /// the quorum. Works for MPC-read markets too, where only the activity
    /// fields (volume, traders, flagged share, sources) matter; there `pool`
    /// names the market the coroner read, and a plot is bound to a market (or
    /// moved to another) only when a quorum names it.
    pub fn report_vitals(&mut self, plot_id: String, observation: Observation, pool: Option<String>) {
        self.assert_coroner();
        self.record_report(&plot_id, &observation, pool.as_deref().map(canonical_key));
    }

    /// Report vital signs for a plot whose market the NEAR MPC network reads
    /// from Solana. `pool` is the market account (a pool, or a pump.fun bonding
    /// curve); `accounts` are the coroner's copies of what the venue reads: a
    /// pool's [pool, token vault, quote vault, token mint], or a curve's
    /// [curve, token mint]. A SOL-quoted market appends the Pyth SOL/USD
    /// account named by `price_feed`. The contract checks them, computes
    /// liquidity, price and market cap itself, and sends their hash to the MPC
    /// network as the expected answer. The rite runs only if the MPC network
    /// independently read exactly that state. The coroners' own liquidity,
    /// price and market cap are discarded; their volume, traders, flagged
    /// share and sources are combined across the quorum. Until the quorum is
    /// met the report waits, nothing is sent to the MPC network and this
    /// returns `null`. The reports are spent only once the MPC network has
    /// confirmed the market; if it doesn't answer, they wait for another try.
    pub fn observe_market(
        &mut self,
        plot_id: String,
        observation: Observation,
        pool: String,
        anchor_tx: String,
        accounts: Vec<AccountSnapshot>,
        price_feed: Option<String>,
    ) -> PromiseOrValue<Option<PlotState>> {
        self.assert_coroner();
        let pool = canonical_key(&pool);
        let Some(agreed) = self.agree(&plot_id, observation, Some(pool.clone())) else {
            return PromiseOrValue::Value(None);
        };
        let (args, o, binding, reading) = self.prepare_market(&plot_id, agreed.observation.clone(), pool, anchor_tx, accounts, price_feed);
        let agreement = Agreement { counted: agreed.counted(), majority: self.majority_passes(&plot_id, &agreed.reports, Some(&o)) };
        Promise::new(self.config.mpc_signer.clone())
            .function_call("verify_foreign_transaction", args.into_bytes(), ONE_YOCTO, GAS_VERIFY)
            .then(
                Self::ext(env::current_account_id())
                    .with_static_gas(GAS_ON_MARKET)
                    .on_market_verified(plot_id, o, binding, reading, agreement),
            )
            .into()
    }

    #[private]
    pub fn on_market_verified(
        &mut self,
        plot_id: String,
        observation: Observation,
        binding: PoolBinding,
        reading: MarketReading,
        agreement: Agreement,
        #[callback_result] response: Result<Value, PromiseError>,
    ) -> Option<PlotState> {
        let ok = match &response {
            Ok(v) => v
                .get("payload_hash")
                .and_then(|h| h.as_str())
                .map(|h| h.trim_start_matches("0x").eq_ignore_ascii_case(&reading.proof_hash))
                .unwrap_or(false),
            Err(_) => false,
        };
        if !ok {
            // the reports stay: the next observe_market can count them again
            events::emit("market_unverified", json!({ "plot_id": plot_id, "pool": binding.pool }));
            return None;
        }
        let key = binding_key(&plot_id);
        match raw_get::<PoolBinding>(&key) {
            None => {
                raw_set(&key, &binding);
                events::emit(
                    "pool_bound",
                    json!({ "plot_id": plot_id, "pool": binding.pool, "venue": binding.venue, "quote_mint": binding.quote_mint }),
                );
            }
            Some(b) if b.pool == binding.pool => {}
            // the coin graduated (its PumpSwap pool replaces its bonding curve),
            // or a quorum of coroners moved the plot to the market it trades in now
            Some(b) if binding.migrated_from.as_deref() == Some(b.pool.as_str()) => {
                raw_set(&key, &binding);
                events::emit("pool_migrated", json!({ "plot_id": plot_id, "from": b.pool, "to": binding.pool, "venue": binding.venue }));
            }
            // a concurrent reading bound a different market first
            Some(_) => return None,
        }
        raw_set(&reading_key(&plot_id), &reading);
        events::emit(
            "market_verified",
            json!({
                "plot_id": plot_id,
                "venue": binding.venue,
                "liquidity_usd": reading.liquidity_usd,
                "market_cap_usd": reading.market_cap_usd,
                "price_usd_e18": reading.price_usd_e18,
                "quote_usd_e18": reading.quote_usd_e18,
                "proof_hash": reading.proof_hash,
            }),
        );
        self.spend_reports(&plot_id, &agreement.counted);
        let Some(plot) = self.plots.get(&plot_id) else { return None };
        if matches!(plot.state, PlotState::Risen { .. }) {
            return None;
        }
        // another reading of this moment (or a later one) got here first
        if plot.last_observation.as_ref().is_some_and(|l| l.t.0 >= observation.t.0) {
            return None;
        }
        Some(self.apply_observation(plot_id, observation, agreement.majority))
    }

    /// Allowlists for MPC-read markets. Owner only (frozen once the contract is locked).
    pub fn set_market_config(&mut self, config: MarketConfig) {
        self.assert_owner();
        for v in &config.venues {
            solana::b58(&v.program).unwrap_or_else(|e| fail(e));
        }
        for s in &config.stable_mints {
            solana::b58(&s.mint).unwrap_or_else(|e| fail(e));
        }
        if let Some(feed) = &config.sol_usd {
            sol_feed(feed);
            require!((1..=MAX_PRICE_AGE_SECS).contains(&feed.max_age_secs), "max_age_secs must be between 1 and 3600");
        }
        raw_set(MARKET_CONFIG_KEY, &config);
    }

    // ------------------------------------------------------------------ raise

    /// Raise a grave whose plot has risen. Without a `recipient` it is
    /// permissionless and pays the grave's owner (or the payout address the
    /// owner set). A `recipient` is a one-time destination for this raise only,
    /// such as a NEAR Intents deposit address that swaps the coin on arrival;
    /// it needs the owner's signature (`auth`), or a call from the owner's own
    /// account. Returns the MPC signature request(s); the signed transaction
    /// can be broadcast by anyone. A NEAR coin is paid by `ft_transfer` instead.
    pub fn raise_grave(
        &mut self,
        grave_id: u64,
        solana: Option<SolanaFee>,
        evm: Option<EvmGas>,
        recipient: Option<String>,
        auth: Option<OwnerAuth>,
    ) -> Promise {
        let g = self.grave_or_panic(grave_id);
        let plot = self.plots.get(&g.plot_id).cloned().unwrap_or_else(|| fail("plot not found"));
        require!(matches!(plot.state, PlotState::Risen { .. }), "this plot has not risen");
        let recipient = match recipient {
            Some(r) => {
                let r = canonical_address(g.chain, &r).unwrap_or_else(|e| fail(e));
                self.authorize(&g, "raise_grave", &[("recipient", r.clone())], auth);
                r
            }
            None => default_recipient(&g, g.chain)
                .unwrap_or_else(|| fail("the grave's owner must set a payout address on this chain")),
        };
        let owner_amount = g.amount.0 - g.tithe.0;
        let key = format!("raise:{}", grave_id);
        if g.chain.is_near() {
            // One balance holds every grave of this coin: mark the raise before the transfer leaves.
            require!(!g.raised, "this grave has already been raised");
            self.graves.get_mut(grave_id as u32).unwrap().raised = true;
            self.payouts.insert(
                key.clone(),
                SignedPayout {
                    kind: "raise".into(),
                    chain: g.chain,
                    unsigned: vec![],
                    signatures: vec![],
                    requested_at: U64(now_secs()),
                    signed_at: None,
                    recipient: recipient.clone(),
                    amounts: vec![U128(owner_amount), g.tithe],
                    path: g.path.clone(),
                },
            );
            events::emit("raise_requested", json!({ "grave_id": grave_id, "recipient": recipient }));
            return self.near_payout(&g.token, &recipient, owner_amount, key);
        }
        let ossuary =
            self.ossuaries.get(&g.chain).cloned().unwrap_or_else(|| fail("ossuary not prepared for this chain"));
        let (unsigned, payloads, domain) = if g.chain.is_solana() {
            let fee = solana.unwrap_or_else(|| fail("solana fee payer and blockhash required"));
            let msg = solana::raise_message(
                solana::b58(&fee.fee_payer).unwrap_or_else(|e| fail(e)),
                solana::b58(&g.grave_address).unwrap(),
                solana::b58(g.token_account.as_deref().unwrap()).unwrap(),
                solana::b58(&g.token).unwrap(),
                solana::b58(g.token_program.as_deref().unwrap()).unwrap(),
                g.decimals,
                solana::b58(&recipient).unwrap_or_else(|e| fail(e)),
                u64::try_from(owner_amount).unwrap(),
                solana::b58(&ossuary).unwrap(),
                u64::try_from(g.tithe.0).unwrap(),
                solana::b58(&fee.blockhash).unwrap_or_else(|e| fail(e)),
            );
            let h = hex::encode(&msg);
            (vec![h.clone()], vec![json!({ "Eddsa": h })], self.config.domain_eddsa)
        } else {
            let gas = self.check_gas(evm);
            let token = evm::parse_address(&g.token).unwrap();
            let to_owner = evm::parse_address(&recipient).unwrap_or_else(|e| fail(e));
            let to_ossuary = evm::parse_address(&ossuary).unwrap();
            let chain_id = g.chain.evm_chain_id().unwrap();
            let mut unsigned = vec![];
            let mut payloads = vec![];
            for (nonce, to, amount) in [(0u64, to_owner, owner_amount), (1u64, to_ossuary, g.tithe.0)] {
                if amount == 0 {
                    continue;
                }
                let tx = evm::Eip1559 {
                    chain_id,
                    nonce,
                    max_priority_fee_per_gas: gas.max_priority_fee_per_gas.0,
                    max_fee_per_gas: gas.max_fee_per_gas.0,
                    gas_limit: gas.gas_limit.0,
                    to: token,
                    value: 0,
                    data: evm::erc20_transfer_data(&to, amount),
                };
                unsigned.push(hex::encode(tx.unsigned()));
                payloads.push(json!({ "Ecdsa": hex::encode(tx.signing_hash()) }));
            }
            (unsigned, payloads, self.config.domain_ecdsa)
        };
        self.payouts.insert(
            key.clone(),
            SignedPayout {
                kind: "raise".into(),
                chain: g.chain,
                unsigned,
                signatures: vec![],
                requested_at: U64(now_secs()),
                signed_at: None,
                recipient: recipient.clone(),
                amounts: vec![U128(owner_amount), g.tithe],
                path: g.path.clone(),
            },
        );
        events::emit("raise_requested", json!({ "grave_id": grave_id, "recipient": recipient }));
        self.request_signatures(&g.path, domain, payloads, key)
    }

    /// Claim a grave's share of a resurrection that happened while it rested.
    /// With no `recipient`, pays the owner's origin address (anyone may trigger).
    /// A custom recipient requires the owner's signature.
    #[allow(clippy::too_many_arguments)]
    pub fn claim_share(
        &mut self,
        grave_id: u64,
        event_id: u32,
        recipient: Option<String>,
        auth: Option<OwnerAuth>,
        solana: Option<SolanaFee>,
        evm: Option<EvmGas>,
    ) -> Promise {
        let g = self.grave_or_panic(grave_id);
        let e = self.events.get(event_id).cloned().unwrap_or_else(|| fail("event not found"));
        let share = self.share_of(&g, &e).unwrap_or_else(|reason| fail(reason));
        require!(share > 0, "this grave's share rounds to zero");
        let claim_key = format!("{}:{}", grave_id, event_id);
        require!(!self.claims.contains_key(&claim_key), "already claimed");
        require!(
            e.chain.is_near() || self.tithe_collected(&e.plot_id),
            "raise the risen graves first: that's when the tithe reaches the ossuary"
        );
        let recipient = match recipient {
            Some(r) => {
                let r = canonical_address(e.chain, &r).unwrap_or_else(|x| fail(x));
                self.authorize(&g, "claim_share", &[("event", event_id.to_string()), ("recipient", r.clone())], auth);
                r
            }
            None => default_recipient(&g, e.chain)
                .unwrap_or_else(|| fail("a recipient on the risen token's chain is required")),
        };
        self.claims.insert(claim_key.clone(), U128(share));
        self.grave_log(grave_id, "earned", Some(g.owner_id.clone()), Some(share), Some(e.symbol.clone()), Some(format!("rising #{} (per-grave share), paid to {}", event_id, recipient)));
        let key = format!("share:{}", claim_key);
        self.sign_ossuary_payout(&e, recipient, share, key, solana, evm)
    }

    /// Protocol upkeep from a resurrection (owner only).
    pub fn claim_upkeep(
        &mut self,
        event_id: u32,
        recipient: String,
        solana: Option<SolanaFee>,
        evm: Option<EvmGas>,
    ) -> Promise {
        self.assert_owner();
        let e = self.events.get(event_id).cloned().unwrap_or_else(|| fail("event not found"));
        let claim_key = format!("upkeep:{}", event_id);
        require!(!self.claims.contains_key(&claim_key), "already claimed");
        require!(e.upkeep_amount.0 > 0, "nothing to claim");
        let recipient = canonical_address(e.chain, &recipient).unwrap_or_else(|x| fail(x));
        self.claims.insert(claim_key.clone(), e.upkeep_amount);
        self.sign_ossuary_payout(&e, recipient, e.upkeep_amount.0, claim_key, solana, evm)
    }

    #[private]
    pub fn on_payout_signed(&mut self, key: String, count: u32) -> bool {
        let mut sigs = vec![];
        for i in 0..count as u64 {
            #[allow(deprecated)]
            match env::promise_result(i) {
                PromiseResult::Successful(bytes) => sigs.push(String::from_utf8(bytes).unwrap_or_default()),
                _ => {
                    // Signing failed or timed out. Release the claim so it can be retried.
                    self.release_payout(&key);
                    events::emit("payout_signing_failed", json!({ "key": key }));
                    return false;
                }
            }
        }
        let mut amounts = vec![];
        if let Some(mut p) = self.payouts.get(&key).cloned() {
            p.signatures = sigs;
            p.signed_at = Some(U64(now_secs()));
            amounts = p.amounts.clone();
            self.payouts.insert(key.clone(), p);
        }
        if let Some(id) = key.strip_prefix("raise:").and_then(|s| s.parse::<u32>().ok()) {
            let first_raise = self.graves.get(id).is_some_and(|g| !g.raised);
            if let Some(g) = self.graves.get_mut(id) {
                g.raised = true;
            }
            if first_raise {
                let g = self.graves.get(id).cloned().unwrap();
                let symbol = self.plot_symbol(&g.plot_id);
                self.grave_log(
                    id as u64,
                    "raised",
                    Some(g.owner_id.clone()),
                    amounts.first().map(|a| a.0),
                    symbol,
                    Some(format!("tithe {} to the ossuary", amounts.get(1).map(|a| a.0).unwrap_or(0))),
                );
            }
        }
        events::emit("payout_signed", json!({ "key": key }));
        true
    }

    // ---------------------------------------------------------- owner actions

    pub fn set_epitaph(&mut self, grave_id: u64, epitaph: String, auth: Option<OwnerAuth>) {
        require!(epitaph.chars().count() <= MAX_EPITAPH, "epitaph is too long");
        let g = self.grave_or_panic(grave_id);
        self.authorize(&g, "set_epitaph", &[("epitaph", epitaph.clone())], auth);
        self.grave_log(grave_id, "epitaph", Some(g.owner_id.clone()), None, None, Some(epitaph.clone()));
        self.graves.get_mut(grave_id as u32).unwrap().epitaph = Some(epitaph);
    }

    pub fn set_payout_address(&mut self, grave_id: u64, address: String, auth: Option<OwnerAuth>) {
        let g = self.grave_or_panic(grave_id);
        let address = canonical_address(g.chain, &address).unwrap_or_else(|e| fail(e));
        self.authorize(&g, "set_payout_address", &[("address", address.clone())], auth);
        self.graves.get_mut(grave_id as u32).unwrap().payout_to = Some(address);
    }

    /// Transfer a grave (and everything it is owed) to another account, using
    /// a wallet signature. Named NEAR owners can also use `nft_transfer`.
    pub fn transfer_grave(&mut self, grave_id: u64, receiver_id: AccountId, auth: Option<OwnerAuth>) {
        let g = self.grave_or_panic(grave_id);
        self.authorize(&g, "transfer_grave", &[("receiver", receiver_id.to_string())], auth);
        self.internal_transfer(grave_id, &g.owner_id, &receiver_id, None);
    }

    // --------------------------------------------------------------- candles

    /// Light a candle on a grave: one per mourner per grave, forever. Wallet
    /// mourners (Solana or EVM implicit accounts) sign
    /// `action_message(.., "light_candle", grave, [mourner], nonce 0)`, so a
    /// relayer can pay the gas without being able to forge a mourner. A named
    /// NEAR account lights its own candle by calling directly. Candles are a
    /// social signal and never touch funds.
    pub fn light_candle(&mut self, grave_id: u64, mourner: AccountId, signature: Option<String>) -> U64 {
        self.grave_or_panic(grave_id);
        match auth::owner_kind(&mourner) {
            auth::OwnerKind::Named => {
                require!(env::predecessor_account_id() == mourner, "named mourners light their own candles");
            }
            _ => {
                let sig = signature.unwrap_or_else(|| fail("a wallet signature from the mourner is required"));
                let msg = auth::action_message(
                    env::current_account_id().as_str(),
                    "light_candle",
                    grave_id,
                    &[("mourner", mourner.to_string())],
                    0,
                );
                require!(auth::verify_owner_signature(&mourner, &msg, &sig), "invalid mourner signature");
            }
        }
        let lit = candle_key(grave_id, &mourner);
        require!(!env::storage_has_key(&lit), "this mourner already lit a candle here");
        env::storage_write(&lit, &[1]);
        let count = raw_get::<u64>(&candle_count_key(grave_id)).unwrap_or(0) + 1;
        raw_set(&candle_count_key(grave_id), &count);
        let total = raw_get::<u64>(CANDLE_TOTAL_KEY).unwrap_or(0) + 1;
        raw_set(CANDLE_TOTAL_KEY, &total);
        events::emit("candle", json!({ "grave_id": grave_id, "mourner": mourner, "candles": U64(count) }));
        U64(count)
    }
}

// ----------------------------------------------------------------- internals

impl Contract {
    pub(crate) fn assert_owner(&self) {
        require!(env::predecessor_account_id() == self.config.owner_id, "only the owner can do this");
    }

    /// Market allowlists: owner-set, or the network's defaults.
    pub(crate) fn market_config(&self) -> MarketConfig {
        raw_get(MARKET_CONFIG_KEY).unwrap_or_else(|| default_market_config(self.config.network))
    }

    /// Check a coroner's account copies for `observe_market` and build
    /// everything the MPC round trip needs: the `verify_foreign_transaction`
    /// args (with the expected hash), the observation with verified numbers,
    /// the pool binding and the reading.
    ///
    /// A plot is bound to a market only if a quorum of coroners named it (the
    /// caller, and waiting reports of the same moment). Once bound, it reads
    /// only that market, except that a bonding curve gives way to its own
    /// graduation pool, and a quorum of at least `MIN_REBIND_QUORUM` can move
    /// it to another market.
    pub(crate) fn prepare_market(
        &self,
        plot_id: &str,
        observation: Observation,
        pool: String,
        anchor_tx: String,
        accounts: Vec<AccountSnapshot>,
        price_feed: Option<String>,
    ) -> (String, Observation, PoolBinding, MarketReading) {
        let plot = self.plots.get(plot_id).cloned().unwrap_or_else(|| fail("plot not found"));
        require!(plot.chain.is_solana(), "MPC-read markets are Solana-only");
        require!(!matches!(plot.state, PlotState::Risen { .. }), "this plot has already risen");
        let bound = self.pool_binding(plot_id);
        let named = self.quorum_named(plot_id, &pool, observation.t.0);
        let cfg = self.market_config();
        let decode = |s: &str| solana::b58(s).unwrap_or_else(|e| fail(e));
        let venues: Vec<([u8; 32], Venue)> = cfg.venues.iter().map(|v| (decode(&v.program), v.venue)).collect();
        let stables: Vec<([u8; 32], u8)> = cfg.stable_mints.iter().map(|s| (decode(&s.mint), s.decimals)).collect();
        let snaps: Vec<([u8; 32], Vec<u8>)> = accounts.iter().map(|a| (decode(&a.owner), a.data.0.clone())).collect();
        let rules = market::Rules {
            venues: &venues,
            stables: &stables,
            sol_feed: cfg.sol_usd.as_ref().map(sol_feed),
            now_secs: now_secs(),
            // devnet test tokens keep their mint authority; on mainnet it would let its holder set the market cap
            refuse_mintable: !plot.chain.is_testnet(),
        };
        let token = decode(&plot.token);
        let market_key = decode(&pool);
        let price_key = price_feed.as_deref().map(decode);
        let prepared = market::prepare(token, plot.decimals, market_key, price_key, &snaps, &rules).unwrap_or_else(|e| fail(e));
        let program = snaps[0].0;
        let migrated_from = match &bound {
            None => {
                require!(named, "a quorum of coroners must name this pool before the plot is bound to it");
                None
            }
            Some(b) if b.pool == pool => None,
            Some(b) => {
                let graduated = b.venue == Venue::PumpCurve
                    && prepared.venue == Venue::PumpSwap
                    && market::migration_pool(&token, &prepared.quote_mint, &decode(&b.program), &program) == Some(market_key);
                let moved = named && self.quorum().min_coroners >= MIN_REBIND_QUORUM;
                require!(graduated || moved, "this plot is bound to a different pool");
                Some(b.pool.clone())
            }
        };
        let sig = bs58::decode(&anchor_tx).into_vec().unwrap_or_else(|_| fail("invalid anchor tx"));
        let sig: [u8; 64] = sig.try_into().unwrap_or_else(|_| fail("anchor tx signature must be 64 bytes"));
        let req = ForeignRequest::SolanaAccounts {
            tx_signature: sig,
            accounts: prepared.keys.clone(),
            finality: SvmFinality::Finalized,
        };
        let values: Vec<ExtractedValue> = snaps
            .into_iter()
            .map(|(owner, data)| ExtractedValue::SvmAccount(foreign::SvmAccount { owner, data }))
            .collect();
        let expected = foreign::expected_payload_hash(&req, &values);
        let r = prepared.reading;
        let now = U64(now_secs());
        let binding = PoolBinding {
            pool,
            venue: prepared.venue,
            program: solana::to_b58(&program),
            token_vault: prepared.token_vault.map(|k| solana::to_b58(&k)),
            quote_vault: prepared.quote_vault.map(|k| solana::to_b58(&k)),
            quote_mint: solana::to_b58(&prepared.quote_mint),
            bound_at: now,
            migrated_from,
        };
        let reading = MarketReading {
            liquidity_usd: U64(r.liquidity_usd),
            price_usd_e18: U128(r.price_usd_e18),
            market_cap_usd: U64(r.market_cap_usd),
            token_reserve: U64(r.token_reserve),
            quote_reserve: U64(r.quote_reserve),
            real_quote_reserve: U64(r.real_quote_reserve),
            supply: U64(r.supply),
            quote_usd_e18: U128(r.quote_usd_e18),
            price_feed: prepared.price_feed.map(|k| solana::to_b58(&k)),
            anchor_tx,
            proof_hash: hex::encode(expected),
            at: now,
        };
        let mut o = observation;
        o.liquidity_usd = U64(r.liquidity_usd);
        o.price_usd_e18 = U128(r.price_usd_e18);
        o.market_cap_usd = U64(r.market_cap_usd);
        (foreign::verify_args_json(&req, &expected, self.config.domain_foreign), o, binding, reading)
    }

    pub(crate) fn candles(&self, grave_id: u64) -> u64 {
        raw_get(&candle_count_key(grave_id)).unwrap_or(0)
    }

    pub(crate) fn has_lit(&self, grave_id: u64, mourner: &AccountId) -> bool {
        env::storage_has_key(&candle_key(grave_id, mourner))
    }

    pub(crate) fn candle_total(&self) -> u64 {
        raw_get(CANDLE_TOTAL_KEY).unwrap_or(0)
    }

    pub(crate) fn pool_binding(&self, plot_id: &str) -> Option<PoolBinding> {
        raw_get(&binding_key(plot_id))
    }

    pub(crate) fn market_reading(&self, plot_id: &str) -> Option<MarketReading> {
        raw_get(&reading_key(plot_id))
    }

    /// The coroner quorum: owner-set, or one coroner (the v1 behaviour).
    pub(crate) fn quorum(&self) -> Quorum {
        raw_get(QUORUM_KEY).unwrap_or(Quorum { min_coroners: 1, max_report_age_secs: DEFAULT_REPORT_AGE_SECS })
    }

    /// The coroner set's version: bumped by every owner change to the
    /// coroners or the quorum.
    pub(crate) fn coroner_epoch(&self) -> u32 {
        raw_get(EPOCH_KEY).unwrap_or(0)
    }

    fn next_coroner_epoch(&mut self) {
        let e = self.coroner_epoch() + 1;
        raw_set(EPOCH_KEY, &e);
        events::emit("coroner_epoch", json!({ "epoch": e }));
    }

    /// Reports from current coroners, filed under the current coroner set,
    /// waiting for the quorum.
    pub(crate) fn vitals_reports(&self, plot_id: &str) -> Vec<VitalsReport> {
        let epoch = self.coroner_epoch();
        self.coroners
            .iter()
            .filter_map(|c| {
                raw_get::<StoredReport>(&report_key(plot_id, c))
                    .filter(|r| r.epoch == epoch)
                    .map(|r| VitalsReport { coroner: c.clone(), observation: r.observation, pool: r.pool })
            })
            .collect()
    }

    /// Waiting reports that can count toward a quorum at moment `t`: measured
    /// within the report window of `t`, and after the plot's last observation.
    fn reports_at(&self, plot_id: &str, t: u64) -> Vec<VitalsReport> {
        let q = self.quorum();
        let after = self.plots.get(plot_id).and_then(|p| p.last_observation.as_ref()).map(|l| l.t.0);
        self.vitals_reports(plot_id)
            .into_iter()
            .filter(|r| quorum::same_moment(r.observation.t.0, t, q.max_report_age_secs))
            .filter(|r| after.is_none_or(|a| r.observation.t.0 > a))
            .collect()
    }

    /// Whether a quorum named `pool` for the moment around `t`: the caller,
    /// plus the waiting reports of other coroners that name it.
    fn quorum_named(&self, plot_id: &str, pool: &str, t: u64) -> bool {
        let me = env::predecessor_account_id();
        // through observe_market the caller's own report is stored; count around it
        let around = raw_get::<StoredReport>(&report_key(plot_id, &me))
            .filter(|r| r.epoch == self.coroner_epoch() && r.pool.as_deref() == Some(pool))
            .map(|r| r.observation.t.0)
            .unwrap_or(t);
        let others = self
            .reports_at(plot_id, around)
            .iter()
            .filter(|r| r.coroner != me && r.pool.as_deref() == Some(pool))
            .count();
        1 + others >= self.quorum().min_coroners as usize
    }

    /// Store the calling coroner's report for a plot, replacing its last one.
    fn record_report(&mut self, plot_id: &str, o: &Observation, pool: Option<String>) {
        let plot = self.plots.get(plot_id).unwrap_or_else(|| fail("plot not found"));
        require!(!matches!(plot.state, PlotState::Risen { .. }), "plot has already risen");
        require!(o.t.0 <= now_secs() + rite::CLOCK_SKEW_SECS, "observation is in the future");
        let coroner = env::predecessor_account_id();
        let key = report_key(plot_id, &coroner);
        if let Some(last) = raw_get::<StoredReport>(&key) {
            require!(o.t.0 > last.observation.t.0, "reports must move forward in time");
        }
        raw_set(&key, &StoredReport { observation: o.clone(), pool: pool.clone(), epoch: self.coroner_epoch() });
        events::emit("vitals_reported", json!({ "plot_id": plot_id, "coroner": coroner, "t": o.t, "pool": pool }));
    }

    /// Spend the reports a quorum counted, unless their coroner has filed a
    /// newer one since.
    fn spend_reports(&mut self, plot_id: &str, counted: &[CountedReport]) {
        for c in counted {
            let key = report_key(plot_id, &c.coroner);
            if raw_get::<StoredReport>(&key).is_some_and(|r| r.observation.t == c.t) {
                env::storage_remove(&key);
            }
        }
    }

    /// Whether most of a quorum's reports pass the rite on their own. For an
    /// MPC-read market, `market` supplies the liquidity, price and market cap
    /// every report is judged with.
    fn majority_passes(&self, plot_id: &str, reports: &[VitalsReport], market: Option<&Observation>) -> bool {
        let Some(plot) = self.plots.get(plot_id) else { return false };
        let passing = reports
            .iter()
            .filter(|r| {
                let mut o = r.observation.clone();
                if let Some(m) = market {
                    o.liquidity_usd = m.liquidity_usd;
                    o.price_usd_e18 = m.price_usd_e18;
                    o.market_cap_usd = m.market_cap_usd;
                }
                rite::passes(&plot.terms, plot.baseline_mcap_usd.0, plot.peak_daily_volume_usd.0, &o)
            })
            .count();
        passing * 2 > reports.len()
    }

    /// Record the caller's report, then, if enough current coroners have
    /// reported the same moment, return what they agree on: the combined
    /// observation (see `quorum.rs`), at the median of their times, and the
    /// reports it counted. The caller spends those reports once the rite has
    /// run, so each counts once.
    pub(crate) fn agree(&mut self, plot_id: &str, o: Observation, pool: Option<String>) -> Option<Agreed> {
        self.record_report(plot_id, &o, pool);
        let q = self.quorum();
        let counted = self.reports_at(plot_id, o.t.0);
        if counted.len() < q.min_coroners as usize {
            events::emit(
                "awaiting_quorum",
                json!({ "plot_id": plot_id, "t": o.t, "reports": counted.len(), "needed": q.min_coroners }),
            );
            return None;
        }
        let reports: Vec<Observation> = counted.iter().map(|r| r.observation.clone()).collect();
        let combined = quorum::combine(&reports, quorum::agreed_moment(&reports));
        let coroners: Vec<&AccountId> = counted.iter().map(|r| &r.coroner).collect();
        events::emit(
            "vitals_agreed",
            json!({
                "plot_id": plot_id,
                "t": combined.t,
                "coroners": coroners,
                "liquidity_usd": combined.liquidity_usd,
                "market_cap_usd": combined.market_cap_usd,
                "volume_24h_usd": combined.volume_24h_usd,
                "traders_24h": combined.traders_24h,
                "flagged_share_bps": combined.flagged_share_bps,
                "sources": combined.sources,
            }),
        );
        Some(Agreed { observation: combined, reports: counted })
    }

    /// Appraisals from current coroners, filed under the current coroner set,
    /// waiting for the quorum.
    pub(crate) fn appraisal_reports(&self, path: &str) -> Vec<AppraisalReport> {
        let epoch = self.coroner_epoch();
        self.coroners
            .iter()
            .filter_map(|c| raw_get::<AppraisalReport>(&appraisal_key(path, c)))
            .filter(|r| r.epoch == epoch)
            .collect()
    }

    /// Store the calling coroner's appraisal of a burial, replacing its last one.
    fn record_appraisal(&mut self, path: &str, appraisal: Appraisal) {
        require!(
            !self.grave_by_path.contains_key(path) && !self.pending.contains_key(path),
            "this grave address is already registered"
        );
        check_appraisal(&appraisal);
        let coroner = env::predecessor_account_id();
        self.index_appraisal(&coroner, path);
        let report = AppraisalReport { coroner: coroner.clone(), appraisal, at: U64(now_secs()), epoch: self.coroner_epoch() };
        raw_set(&appraisal_key(path, &coroner), &report);
        events::emit("appraisal_reported", json!({ "path": path, "coroner": coroner }));
    }

    /// Whether a coroner's appraisal of `path` can still count: the burial
    /// isn't registered, and the appraisal is recent and from this coroner set.
    fn appraisal_waiting(&self, path: &str, coroner: &AccountId) -> bool {
        let (now, epoch, window) = (now_secs(), self.coroner_epoch(), self.appraisal_window(path));
        !self.grave_by_path.contains_key(path)
            && !self.pending.contains_key(path)
            && raw_get::<AppraisalReport>(&appraisal_key(path, coroner))
                .is_some_and(|r| r.epoch == epoch && now.saturating_sub(r.at.0) <= window)
    }

    /// How long an appraisal of `path` counts: the vitals window, or longer for
    /// a NEAR burial, which waits for the holder to send after the appraisal.
    fn appraisal_window(&self, path: &str) -> u64 {
        if near::is_near_path(path) {
            near::NEAR_APPRAISAL_SECS
        } else {
            self.quorum().max_report_age_secs as u64
        }
    }

    /// Appraisals of `path` that would count now: current coroner set, inside
    /// the window, and with a plot baseline when the burial opens a plot.
    pub(crate) fn waiting_appraisals(&self, path: &str, opens_plot: bool) -> Vec<AppraisalReport> {
        let (now, window) = (now_secs(), self.appraisal_window(path));
        self.appraisal_reports(path)
            .into_iter()
            .filter(|r| now.saturating_sub(r.at.0) <= window)
            .filter(|r| !opens_plot || r.appraisal.plot.is_some())
            .collect()
    }

    /// Spend a quorum's appraisals of `path` and return them combined. Labels
    /// come from `own` (the registering coroner's) or, for a NEAR burial,
    /// from the earliest appraisal.
    fn spend_appraisals(&mut self, path: &str, counted: Vec<AppraisalReport>, own: Option<&Appraisal>) -> Appraisal {
        for r in &counted {
            env::storage_remove(&appraisal_key(path, &r.coroner));
            self.unindex_appraisal(&r.coroner, path);
        }
        let all: Vec<Appraisal> = counted.iter().map(|r| r.appraisal.clone()).collect();
        let first = counted.iter().min_by(|a, b| (a.at.0, &a.coroner).cmp(&(b.at.0, &b.coroner))).map(|r| &r.appraisal);
        let a = quorum::combine_appraisals(own.or(first).unwrap(), &all);
        let coroners: Vec<&AccountId> = counted.iter().map(|r| &r.coroner).collect();
        events::emit(
            "appraisal_agreed",
            json!({
                "path": path,
                "coroners": coroners,
                "decimals": a.decimals,
                "value_usd_e6": a.value_usd_e6,
                "weight_usd_e6": a.weight_usd_e6,
                "death_score": a.death_score,
                "plot": a.plot,
            }),
        );
        a
    }

    /// A NEAR burial has no registering coroner: if enough coroners appraised
    /// it beforehand, spend their appraisals and return them combined.
    pub(crate) fn agree_waiting_appraisals(&mut self, path: &str, opens_plot: bool) -> Option<Appraisal> {
        let counted = self.waiting_appraisals(path, opens_plot);
        if counted.is_empty() || counted.len() < self.quorum().min_coroners as usize {
            return None;
        }
        Some(self.spend_appraisals(path, counted, None))
    }

    /// Add `path` to the burials `coroner` has appraisals waiting for. At the
    /// cap, appraisals that can no longer count are deleted first.
    fn index_appraisal(&mut self, coroner: &AccountId, path: &str) {
        let key = appraisal_index_key(coroner);
        let mut idx: Vec<String> = raw_get(&key).unwrap_or_default();
        if idx.iter().any(|p| p == path) {
            return;
        }
        if idx.len() >= MAX_WAITING_APPRAISALS {
            let (keep, gone): (Vec<String>, Vec<String>) = idx.into_iter().partition(|p| self.appraisal_waiting(p, coroner));
            for p in &gone {
                env::storage_remove(&appraisal_key(p, coroner));
            }
            idx = keep;
        }
        require!(
            idx.len() < MAX_WAITING_APPRAISALS,
            "too many burials waiting for this coroner's appraisals: let some register or expire first"
        );
        idx.push(path.to_string());
        raw_set(&key, &idx);
    }

    fn unindex_appraisal(&mut self, coroner: &AccountId, path: &str) {
        let key = appraisal_index_key(coroner);
        let mut idx: Vec<String> = raw_get(&key).unwrap_or_default();
        idx.retain(|p| p != path);
        if idx.is_empty() {
            env::storage_remove(&key);
        } else {
            raw_set(&key, &idx);
        }
    }

    /// Delete every appraisal a coroner has waiting (when it is removed).
    fn delete_appraisals_of(&mut self, coroner: &AccountId) {
        let key = appraisal_index_key(coroner);
        for p in raw_get::<Vec<String>>(&key).unwrap_or_default() {
            env::storage_remove(&appraisal_key(&p, coroner));
        }
        env::storage_remove(&key);
    }

    /// Record the caller's appraisal, then, if enough current coroners have
    /// appraised the burial recently, consume their appraisals and return the
    /// combined one. A burial that opens a plot counts only appraisals with a
    /// plot baseline.
    pub(crate) fn agree_appraisal(&mut self, path: &str, own: Appraisal, opens_plot: bool) -> Option<Appraisal> {
        self.record_appraisal(path, own.clone());
        let q = self.quorum();
        let counted = self.waiting_appraisals(path, opens_plot);
        if counted.len() < q.min_coroners as usize {
            events::emit(
                "awaiting_appraisals",
                json!({ "path": path, "appraisals": counted.len(), "needed": q.min_coroners }),
            );
            return None;
        }
        Some(self.spend_appraisals(path, counted, Some(&own)))
    }

    pub(crate) fn assert_coroner(&self) {
        require!(self.coroners.contains(&env::predecessor_account_id()), "only a coroner can do this");
    }

    fn assert_chain(&self, chain: Chain) {
        let ok = chain.is_near()
            || match self.config.network {
                Network::Testnet => chain.is_testnet(),
                Network::Mainnet => !chain.is_testnet(),
            };
        require!(ok, "this chain is not supported on this network");
    }

    fn domain_for(&self, chain: Chain) -> u64 {
        if chain.is_solana() { self.config.domain_eddsa } else { self.config.domain_ecdsa }
    }

    pub(crate) fn grave_or_panic(&self, id: u64) -> Grave {
        require!(id < self.graves.len() as u64, "grave not found");
        self.graves.get(id as u32).cloned().unwrap()
    }

    fn check_gas(&self, gas: Option<EvmGas>) -> EvmGas {
        let gas = gas.unwrap_or_else(|| fail("EVM gas parameters required"));
        require!(gas.gas_limit.0 <= self.config.max_evm_gas_limit.0, "gas limit too high");
        require!(gas.max_fee_per_gas.0 <= self.config.max_evm_fee_per_gas.0, "max fee too high");
        require!(gas.max_priority_fee_per_gas.0 <= gas.max_fee_per_gas.0, "priority fee above max fee");
        gas
    }

    fn abort_pending(&mut self, path: &str, reason: &str) {
        if let Some(p) = self.pending.remove(&path.to_string()) {
            self.pending_deposits.remove(&p.deposit_key);
            events::emit(
                "burial_failed",
                json!({ "path": path, "reason": reason, "deposit": p.deposit_key, "origin_owner": p.args.origin_owner }),
            );
        }
    }

    /// Check the claimed deposit against the derived grave address and build
    /// the MPC verification request + expected payload hash.
    fn prepare_verification(
        &self,
        p: &mut PendingBurial,
        derived_key: &str,
    ) -> Result<(ForeignRequest, [u8; 32]), &'static str> {
        let chain = p.args.chain;
        let grave_address = address_from_derived_key(chain, derived_key)?;
        let (req, values, amount, token_program, decimals) = match &p.args.deposit {
            DepositProof::Solana { tx_signature, token_account, account_program, account_data_hex, mint_data_hex } => {
                let sig = bs58::decode(tx_signature).into_vec().map_err(|_| "invalid tx signature")?;
                let sig: [u8; 64] = sig.try_into().map_err(|_| "tx signature must be 64 bytes")?;
                let account = solana::b58(token_account)?;
                let program = solana::b58(account_program)?;
                require!(
                    program == solana::token_program() || program == solana::token_2022_program(),
                    "grave account is not an SPL token account"
                );
                let data = hex::decode(account_data_hex).map_err(|_| "account data is not hex")?;
                let acc = foreign::parse_spl_token_account(&data)?;
                let mint_key = solana::b58(&p.args.token)?;
                if acc.mint != mint_key {
                    return Err("grave account holds a different token");
                }
                // The MPC network reads the mint too (owned by the same token
                // program as the account), so the grave's decimals are the
                // chain's, not an appraiser's: a payout signs transfer_checked
                // with them, and wrong ones would strand the grave.
                let mint_data = hex::decode(mint_data_hex).map_err(|_| "mint data is not hex")?;
                let mint = market::parse_mint(&mint_data)?;
                if acc.owner != solana::b58(&grave_address)? {
                    return Err("token account is not owned by the grave address");
                }
                if acc.state != 1 {
                    return Err("grave token account is frozen or uninitialised");
                }
                if acc.has_delegate || acc.has_close_authority {
                    return Err("grave token account has a delegate or close authority");
                }
                if acc.amount == 0 {
                    return Err("nothing was buried");
                }
                (
                    ForeignRequest::SolanaAccounts {
                        tx_signature: sig,
                        accounts: vec![account, mint_key],
                        finality: SvmFinality::Finalized,
                    },
                    vec![
                        ExtractedValue::SvmAccount(foreign::SvmAccount { owner: program, data }),
                        ExtractedValue::SvmAccount(foreign::SvmAccount { owner: program, data: mint_data }),
                    ],
                    acc.amount as u128,
                    Some(account_program.clone()),
                    Some(mint.decimals),
                )
            }
            DepositProof::Evm { log } => {
                let l = evm_log_from_arg(log)?;
                let t = foreign::parse_erc20_transfer(&l)?;
                if evm::address_hex(&t.token) != p.args.token {
                    return Err("transfer is for a different token");
                }
                if evm::address_hex(&t.to) != grave_address {
                    return Err("transfer did not go to the grave address");
                }
                if t.amount == 0 {
                    return Err("nothing was buried");
                }
                (
                    ForeignRequest::BaseLog {
                        tx_hash: l.transaction_hash,
                        log_index: l.log_index,
                        finality: EvmFinality::Safe,
                    },
                    vec![ExtractedValue::EvmLog(l)],
                    t.amount,
                    None,
                    None,
                )
            }
            DepositProof::Near { .. } => return Err("deposit proof does not match the chain"),
        };
        let expected = foreign::expected_payload_hash(&req, &values);
        if let Some(d) = decimals {
            p.args.appraisal.decimals = d;
        }
        p.grave_address = Some(grave_address);
        p.amount = Some(U128(amount));
        p.expected_hash = Some(hex::encode(expected));
        p.token_program = token_program;
        Ok((req, expected))
    }

    /// Mint the grave. Every MPC-verified deposit becomes a grave, even if its
    /// plot is stirring or risen, so buried tokens can never be stranded.
    pub(crate) fn inter(&mut self, p: PendingBurial) -> u64 {
        let a = p.args;
        let chain = a.chain;
        let pid = plot_id(chain, &a.token);
        let now = now_secs();
        if !self.plots.contains_key(&pid) {
            let base = a.appraisal.plot.clone().unwrap_or(PlotBaseline {
                baseline_mcap_usd: U64(0),
                peak_daily_volume_usd: U64(0),
                weight_cap_usd_e6: U64(0),
            });
            self.plots.insert(
                pid.clone(),
                Plot {
                    id: pid.clone(),
                    chain,
                    token: a.token.clone(),
                    symbol: a.appraisal.symbol.clone(),
                    name: a.appraisal.name.clone(),
                    decimals: a.appraisal.decimals,
                    image: a.appraisal.image.clone(),
                    terms: self.config.terms.clone(),
                    baseline_mcap_usd: base.baseline_mcap_usd,
                    peak_daily_volume_usd: base.peak_daily_volume_usd,
                    weight_cap_usd_e6: base.weight_cap_usd_e6,
                    opened_at: U64(now),
                    state: PlotState::Resting { false_dawns: 0, last_observed_at: None },
                    grave_count: 0,
                    total_amount: U128(0),
                    total_tithe: U128(0),
                    total_weight_usd_e6: U64(0),
                    observations: 0,
                    last_observation: None,
                },
            );
            events::emit("plot_opened", json!({ "plot_id": pid, "symbol": a.appraisal.symbol }));
        }
        let mut plot = self.plots.get(&pid).cloned().unwrap();
        let resting = matches!(plot.state, PlotState::Resting { .. });
        let amount = p.amount.unwrap().0;
        let tithe = amount * self.config.tithe_bps as u128 / 10_000;
        let room = plot.weight_cap_usd_e6.0.saturating_sub(plot.total_weight_usd_e6.0);
        let weight = if resting && a.appraisal.death_score >= self.config.min_death_score {
            a.appraisal.weight_usd_e6.0.min(room)
        } else {
            0
        };
        let id = self.graves.len() as u64;
        // a NEAR coin's sender is already a NEAR account; a wallet's key becomes one
        let owner_id = if chain.is_near() {
            a.origin_owner.parse().unwrap_or_else(|_| fail("invalid NEAR account id"))
        } else {
            auth::implicit_owner(&a.origin_owner, chain.is_solana()).unwrap_or_else(|e| fail(e))
        };
        let (deposit_tx, deposit_log_index) = match &a.deposit {
            DepositProof::Solana { tx_signature, .. } => (tx_signature.clone(), None),
            DepositProof::Evm { log } => (log.transaction_hash.to_ascii_lowercase(), Some(log.log_index)),
            DepositProof::Near { block_height } => (format!("near block {}", block_height.0), None),
        };
        let token_account = match &a.deposit {
            DepositProof::Solana { token_account, .. } => Some(token_account.clone()),
            _ => None,
        };
        let grave = Grave {
            id,
            plot_id: pid.clone(),
            chain,
            token: a.token.clone(),
            owner_id: owner_id.clone(),
            origin_owner: a.origin_owner.clone(),
            path: p.path.clone(),
            grave_address: p.grave_address.clone().unwrap(),
            token_account,
            token_program: p.token_program.clone(),
            decimals: a.appraisal.decimals,
            amount: U128(amount),
            tithe: U128(tithe),
            value_usd_e6: a.appraisal.value_usd_e6,
            weight_usd_e6: U64(weight),
            death_score: a.appraisal.death_score,
            epitaph: a.epitaph.clone(),
            buried_at: U64(now),
            deposit_tx,
            deposit_log_index,
            proof_hash: p.expected_hash.clone().unwrap_or_default(),
            payout_to: None,
            raised: false,
        };
        plot.grave_count += 1;
        plot.total_amount = U128(plot.total_amount.0 + amount);
        plot.total_tithe = U128(plot.total_tithe.0 + tithe);
        plot.total_weight_usd_e6 = U64(plot.total_weight_usd_e6.0 + weight);
        self.plots.insert(pid.clone(), plot);
        if resting {
            self.total_active_weight += weight as u128;
        }
        self.total_value_buried_e6 += a.appraisal.value_usd_e6.0 as u128;
        self.graves.push(grave);
        self.grave_by_path.insert(p.path.clone(), id);
        self.deposits.insert(p.deposit_key.clone(), id);
        let mut og = self.owner_graves.get(&owner_id).cloned().unwrap_or_default();
        og.push(id);
        self.owner_graves.insert(owner_id.clone(), og);
        let mut pg = self.plot_graves.get(&pid).cloned().unwrap_or_default();
        pg.push(id);
        self.plot_graves.insert(pid.clone(), pg);
        events::nft_mint(&owner_id, id);
        self.open_grave_account(id);
        let grave_address = self.graves.get(id as u32).map(|g| g.grave_address.clone()).unwrap_or_default();
        self.grave_log(
            id,
            "buried",
            Some(owner_id.clone()),
            Some(amount),
            Some(a.appraisal.symbol.clone()),
            Some(format!("{} into {}", chain.key(), grave_address)),
        );
        self.bones_on_burial(id, &owner_id, weight);
        events::emit(
            "burial",
            json!({
                "grave_id": id,
                "plot_id": pid,
                "owner_id": owner_id,
                "amount": U128(amount),
                "weight_usd_e6": U64(weight),
                "deposit": p.deposit_key,
                "proof_hash": p.expected_hash,
            }),
        );
        id
    }

    /// Run the rite on an agreed observation. `majority` says whether most of
    /// the reports it was combined from pass on their own.
    pub(crate) fn apply_observation(&mut self, pid: String, o: Observation, majority: bool) -> PlotState {
        let mut plot = self.plots.get(&pid).cloned().unwrap_or_else(|| fail("plot not found"));
        let event_id = self.events.len();
        let (state, tr) = rite::advance_agreed(
            &plot.terms,
            plot.baseline_mcap_usd.0,
            plot.peak_daily_volume_usd.0,
            &plot.state,
            &o,
            now_secs(),
            event_id,
            majority,
        )
        .unwrap_or_else(|e| fail(e));
        plot.state = state.clone();
        plot.observations += 1;
        plot.last_observation = Some(o.clone());
        let transition = format!("{:?}", tr);
        if tr == rite::Transition::Risen {
            // Since $BONES, the pool is split by BONES held at this moment, after
            // burning what the risen plot's buriers still hold (in one step,
            // however many graves the plot has: see bones.rs).
            let bones = self.bones_era(event_id);
            if bones {
                self.bones_on_rising(&pid);
            }
            let legacy_weight = self.total_active_weight.saturating_sub(plot.total_weight_usd_e6.0 as u128);
            let pool_weight = if bones { self.bones_supply() } else { legacy_weight };
            if bones {
                self.record_bones_supply_at(event_id, pool_weight);
            }
            let tithe = plot.total_tithe.0;
            let (pool, upkeep) = if pool_weight == 0 {
                (0, tithe)
            } else {
                let upkeep = tithe * self.config.upkeep_bps as u128 / 10_000;
                (tithe - upkeep, upkeep)
            };
            self.total_active_weight = legacy_weight;
            let at = match &state {
                PlotState::Risen { at, .. } => *at,
                _ => unreachable!(),
            };
            self.events.push(ResurrectionEvent {
                id: event_id,
                plot_id: pid.clone(),
                chain: plot.chain,
                token: plot.token.clone(),
                at,
                pool_amount: U128(pool),
                upkeep_amount: U128(upkeep),
                pool_weight_usd_e6: U128(pool_weight),
                decimals: plot.decimals,
                symbol: plot.symbol.clone(),
            });
            events::emit(
                "risen",
                json!({ "plot_id": pid, "event_id": event_id, "pool_amount": U128(pool), "pool_weight_usd_e6": U128(pool_weight) }),
            );
        }
        self.plots.insert(pid.clone(), plot);
        events::emit("observation", json!({ "plot_id": pid, "t": o.t, "transition": transition }));
        state
    }

    /// Share of event `e` owed to grave `g`, or why it is not eligible.
    pub(crate) fn share_of(&self, g: &Grave, e: &ResurrectionEvent) -> Result<u128, &'static str> {
        if self.bones_era(e.id) {
            return Err("since $BONES, risings pay BONES holders (claim_bones)");
        }
        if g.plot_id == e.plot_id {
            return Err("a grave does not share in its own plot's rising");
        }
        if g.buried_at.0 >= e.at.0 {
            return Err("this grave was buried after the rising");
        }
        if g.weight_usd_e6.0 == 0 {
            return Err("this grave carries no ossuary weight");
        }
        if let Some(p) = self.plots.get(&g.plot_id) {
            if let PlotState::Risen { at, .. } = p.state {
                if at.0 <= e.at.0 {
                    return Err("this grave's own plot had already risen");
                }
            }
        }
        if e.pool_weight_usd_e6.0 == 0 {
            return Err("no pool weight");
        }
        Ok(e.pool_amount.0 * g.weight_usd_e6.0 as u128 / e.pool_weight_usd_e6.0)
    }

    fn sign_ossuary_payout(
        &mut self,
        e: &ResurrectionEvent,
        recipient: String,
        amount: u128,
        key: String,
        solana: Option<SolanaFee>,
        evm: Option<EvmGas>,
    ) -> Promise {
        let kind = if key.starts_with("upkeep") { "upkeep" } else { "share" };
        if e.chain.is_near() {
            // the claim is already recorded; this contract holds the coin
            self.payouts.insert(
                key.clone(),
                SignedPayout {
                    kind: kind.into(),
                    chain: e.chain,
                    unsigned: vec![],
                    signatures: vec![],
                    requested_at: U64(now_secs()),
                    signed_at: None,
                    recipient: recipient.clone(),
                    amounts: vec![U128(amount)],
                    path: ossuary_path(e.chain),
                },
            );
            return self.near_payout(&e.token, &recipient, amount, key);
        }
        let ossuary = self.ossuaries.get(&e.chain).cloned().unwrap_or_else(|| fail("ossuary not prepared"));
        let path = ossuary_path(e.chain);
        let (unsigned, payloads, domain) = if e.chain.is_solana() {
            let fee = solana.unwrap_or_else(|| fail("solana fee payer and blockhash required"));
            // Token program: taken from any grave of the risen plot (all share the mint).
            let program = self
                .plot_graves
                .get(&e.plot_id)
                .and_then(|ids| ids.first().copied())
                .and_then(|id| self.graves.get(id as u32))
                .and_then(|g| g.token_program.clone())
                .unwrap_or_else(|| fail("unknown token program"));
            let msg = solana::ossuary_payout_message(
                solana::b58(&fee.fee_payer).unwrap_or_else(|x| fail(x)),
                solana::b58(&ossuary).unwrap(),
                solana::b58(&e.token).unwrap(),
                solana::b58(&program).unwrap(),
                e.decimals,
                solana::b58(&recipient).unwrap_or_else(|x| fail(x)),
                u64::try_from(amount).unwrap(),
                solana::b58(&fee.blockhash).unwrap_or_else(|x| fail(x)),
            );
            let h = hex::encode(&msg);
            (vec![h.clone()], vec![json!({ "Eddsa": h })], self.config.domain_eddsa)
        } else {
            let gas = self.check_gas(evm);
            let nonce = self.ossuary_nonces.get(&e.chain).copied().unwrap_or(0);
            self.ossuary_nonces.insert(e.chain, nonce + 1);
            let tx = evm::Eip1559 {
                chain_id: e.chain.evm_chain_id().unwrap(),
                nonce,
                max_priority_fee_per_gas: gas.max_priority_fee_per_gas.0,
                max_fee_per_gas: gas.max_fee_per_gas.0,
                gas_limit: gas.gas_limit.0,
                to: evm::parse_address(&e.token).unwrap(),
                value: 0,
                data: evm::erc20_transfer_data(&evm::parse_address(&recipient).unwrap_or_else(|x| fail(x)), amount),
            };
            (
                vec![hex::encode(tx.unsigned())],
                vec![json!({ "Ecdsa": hex::encode(tx.signing_hash()) })],
                self.config.domain_ecdsa,
            )
        };
        self.payouts.insert(
            key.clone(),
            SignedPayout {
                kind: kind.into(),
                chain: e.chain,
                unsigned,
                signatures: vec![],
                requested_at: U64(now_secs()),
                signed_at: None,
                recipient,
                amounts: vec![U128(amount)],
                path: path.clone(),
            },
        );
        self.request_signatures(&path, domain, payloads, key)
    }

    fn request_signatures(&self, path: &str, domain: u64, payloads: Vec<Value>, key: String) -> Promise {
        let count = payloads.len() as u32;
        require!(count > 0, "nothing to sign");
        let mut joined: Option<Promise> = None;
        for payload in payloads {
            let args = json!({ "request": { "path": path, "payload_v2": payload, "domain_id": domain } });
            let p = Promise::new(self.config.mpc_signer.clone()).function_call(
                "sign",
                serde_json::to_vec(&args).unwrap(),
                ONE_YOCTO,
                GAS_SIGN,
            );
            joined = Some(match joined {
                None => p,
                Some(j) => j.and(p),
            });
        }
        joined
            .unwrap()
            .then(Self::ext(env::current_account_id()).with_static_gas(GAS_ON_SIGNED).on_payout_signed(key, count))
    }

    /// Owner authorisation: named NEAR owners call directly; implicit owners
    /// (Solana / EVM keys) sign the canonical action message with their wallet.
    pub(crate) fn authorize(&mut self, g: &Grave, action: &str, fields: &[(&str, String)], auth: Option<OwnerAuth>) {
        // An owner signing a NEAR transaction from its own account needs no
        // message signature, named or implicit: holding the key is the proof.
        if env::predecessor_account_id() == g.owner_id {
            return;
        }
        match auth::owner_kind(&g.owner_id) {
            auth::OwnerKind::Named => {
                require!(env::predecessor_account_id() == g.owner_id, "only the grave's owner can do this");
            }
            _ => {
                let a = auth.unwrap_or_else(|| fail("a wallet signature from the grave's owner is required"));
                let expected = self.nonces.get(&g.owner_id).copied().unwrap_or(0);
                require!(a.nonce == expected, "stale or reused signature nonce");
                let msg = auth::action_message(env::current_account_id().as_str(), action, g.id, fields, a.nonce);
                require!(auth::verify_owner_signature(&g.owner_id, &msg, &a.signature), "invalid owner signature");
                self.nonces.insert(g.owner_id.clone(), expected + 1);
            }
        }
    }

    pub(crate) fn internal_transfer(&mut self, grave_id: u64, from: &AccountId, to: &AccountId, memo: Option<String>) {
        require!(from != to, "cannot transfer to the current owner");
        let g = self.graves.get_mut(grave_id as u32).unwrap();
        g.owner_id = to.clone();
        // Payout address must be re-set by the new owner.
        g.payout_to = None;
        let mut a = self.owner_graves.get(from).cloned().unwrap_or_default();
        a.retain(|x| *x != grave_id);
        self.owner_graves.insert(from.clone(), a);
        let mut b = self.owner_graves.get(to).cloned().unwrap_or_default();
        b.push(grave_id);
        self.owner_graves.insert(to.clone(), b);
        self.grave_log(grave_id, "transferred", Some(to.clone()), None, None, Some(format!("from {}", from)));
        events::nft_transfer(from, to, grave_id, memo);
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod near_tests;
