pub use crate::market::Venue;
use near_sdk::json_types::{U64, U128};
use near_sdk::{AccountId, near};

/// Origin chains a grave can live on. The MPC testnet verifies Solana devnet
/// and Base Sepolia; mainnet verifies Solana and Base mainnet. `Near` is the
/// network this contract runs on, whichever that is: NEAR tokens need no MPC
/// verification (see `near.rs`).
#[near(serializers = [borsh, json])]
#[serde(rename_all = "kebab-case")]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Chain {
    Sol,
    Base,
    SolDevnet,
    BaseSepolia,
    // appended, so graves and plots stored before it keep their encoding
    Near,
}

impl Chain {
    pub fn key(&self) -> &'static str {
        match self {
            Chain::Sol => "sol",
            Chain::Base => "base",
            Chain::SolDevnet => "sol-devnet",
            Chain::BaseSepolia => "base-sepolia",
            Chain::Near => "near",
        }
    }
    pub fn is_solana(&self) -> bool {
        matches!(self, Chain::Sol | Chain::SolDevnet)
    }
    pub fn is_near(&self) -> bool {
        matches!(self, Chain::Near)
    }
    /// Whether addresses on the two chains look alike: Solana with Solana,
    /// EVM with EVM, NEAR with NEAR.
    pub fn same_family(&self, other: Chain) -> bool {
        self.is_solana() == other.is_solana() && self.is_near() == other.is_near()
    }
    pub fn is_testnet(&self) -> bool {
        matches!(self, Chain::SolDevnet | Chain::BaseSepolia)
    }
    pub fn evm_chain_id(&self) -> Option<u64> {
        match self {
            Chain::Base => Some(8453),
            Chain::BaseSepolia => Some(84532),
            _ => None,
        }
    }
}

#[near(serializers = [borsh, json])]
#[serde(rename_all = "lowercase")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    Testnet,
    Mainnet,
}

/// The resurrection rule. Snapshotted into every plot when it opens, so the
/// terms a grave was buried under can never change afterwards.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Terms {
    pub min_liquidity_usd: U64,
    pub min_volume_24h_usd: U64,
    pub min_peak_volume_share_bps: u16,
    pub min_traders_24h: u32,
    pub max_volume_to_liquidity_x100: u32,
    pub min_mcap_multiple_x100: u32,
    pub min_mcap_usd: U64,
    pub max_flagged_share_bps: u16,
    pub min_sources: u8,
    pub window_secs: U64,
    pub max_gap_secs: U64,
    pub min_observations: u32,
}

impl Terms {
    pub fn mainnet() -> Self {
        Terms {
            min_liquidity_usd: U64(50_000),
            min_volume_24h_usd: U64(25_000),
            min_peak_volume_share_bps: 1_000,
            min_traders_24h: 100,
            max_volume_to_liquidity_x100: 2_000,
            min_mcap_multiple_x100: 500,
            min_mcap_usd: U64(250_000),
            max_flagged_share_bps: 3_000,
            min_sources: 2,
            window_secs: U64(14 * 86_400),
            max_gap_secs: U64(36 * 3_600),
            min_observations: 14,
        }
    }
    /// Same thresholds, compressed timers so the full rite can be demonstrated.
    pub fn testnet() -> Self {
        Terms { window_secs: U64(6 * 60), max_gap_secs: U64(3 * 60), min_observations: 3, ..Self::mainnet() }
    }
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Observation {
    /// unix seconds the coroner measured at
    pub t: U64,
    /// USD price scaled by 1e18
    pub price_usd_e18: U128,
    pub market_cap_usd: U64,
    pub liquidity_usd: U64,
    pub volume_24h_usd: U64,
    pub traders_24h: u32,
    pub flagged_share_bps: u16,
    pub sources: u8,
}

/// How many coroners must agree before the rite moves or a burial is
/// registered (see `quorum.rs`). Owner-set. The default, one coroner, is the
/// v1 behaviour.
#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Quorum {
    /// distinct current coroners whose reports must count
    pub min_coroners: u8,
    /// reports count together only if measured within this many seconds of
    /// the report that completes the quorum
    pub max_report_age_secs: u32,
}

/// A coroner's appraisal of a burial, waiting for the quorum.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct AppraisalReport {
    pub coroner: AccountId,
    pub appraisal: Appraisal,
    /// when the contract recorded it, unix seconds
    pub at: U64,
    /// the coroner set it was filed under (`get_coroner_epoch`); it counts only in that one
    pub epoch: u32,
}

/// A coroner's report for a plot, waiting for the quorum.
#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VitalsReport {
    pub coroner: AccountId,
    pub observation: Observation,
    /// the market the coroner read, for a plot whose market the MPC network reads
    pub pool: Option<String>,
}

/// A vitals report as stored.
#[near(serializers = [borsh])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredReport {
    pub observation: Observation,
    pub pool: Option<String>,
    /// the coroner set it was filed under; it counts only in that one
    pub epoch: u32,
}

/// A report that counted toward a quorum: who filed it and the moment it measured.
#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CountedReport {
    pub coroner: AccountId,
    pub t: U64,
}

/// What a quorum agreed on, carried to the MPC callback of `observe_market`.
#[near(serializers = [json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agreement {
    /// the reports to spend once the MPC network confirms the market
    pub counted: Vec<CountedReport>,
    /// most of those reports pass the rite on their own (with the MPC-read market)
    pub majority: bool,
}

#[near(serializers = [borsh, json])]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE")]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlotState {
    Resting { false_dawns: u32, last_observed_at: Option<U64> },
    Stirring { since: U64, last_at: U64, count: u32, false_dawns: u32 },
    Risen { at: U64, false_dawns: u32, event_id: u32 },
}

/// All graves of one token. Opens with the first burial.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct Plot {
    pub id: String,
    pub chain: Chain,
    pub token: String,
    pub symbol: String,
    pub name: String,
    pub decimals: u8,
    pub image: Option<String>,
    pub terms: Terms,
    /// Market cap when the plot opened (dead-period median), USD
    pub baseline_mcap_usd: U64,
    /// Pre-death peak daily volume (7d rolling avg), USD
    pub peak_daily_volume_usd: U64,
    /// Max total ossuary weight this plot may carry (sybil limit), USD e6
    pub weight_cap_usd_e6: U64,
    pub opened_at: U64,
    pub state: PlotState,
    pub grave_count: u32,
    pub total_amount: U128,
    pub total_tithe: U128,
    pub total_weight_usd_e6: U64,
    pub observations: u32,
    pub last_observation: Option<Observation>,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct Grave {
    pub id: u64,
    pub plot_id: String,
    pub chain: Chain,
    pub token: String,
    /// NEAR implicit account derived from the depositor's own key:
    /// 64-hex for Solana (ed25519), 0x+40-hex for EVM (NEP-518). Or a named
    /// NEAR account after a transfer.
    pub owner_id: AccountId,
    /// Depositor's address on the origin chain (base58 or 0x)
    pub origin_owner: String,
    /// Chain-signature derivation path. The grave's address is derived from
    /// (this contract, path) and only this contract can sign for it.
    pub path: String,
    pub grave_address: String,
    /// Solana: the token account holding the buried tokens
    pub token_account: Option<String>,
    /// Solana: SPL Token or Token-2022 program that owns token_account
    pub token_program: Option<String>,
    pub decimals: u8,
    pub amount: U128,
    pub tithe: U128,
    pub value_usd_e6: U64,
    pub weight_usd_e6: U64,
    pub death_score: u8,
    pub epitaph: Option<String>,
    pub buried_at: U64,
    pub deposit_tx: String,
    pub deposit_log_index: Option<U64>,
    /// sha256 payload the MPC network signed when it verified the deposit
    pub proof_hash: String,
    /// Optional payout address override (same family as origin chain)
    pub payout_to: Option<String>,
    pub raised: bool,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct ResurrectionEvent {
    pub id: u32,
    pub plot_id: String,
    pub chain: Chain,
    pub token: String,
    pub at: U64,
    /// Tokens of the risen plot that flow to the ossuary, minus upkeep
    pub pool_amount: U128,
    pub upkeep_amount: U128,
    /// Sum of weights of every grave (in other plots) resting at the moment of rising
    pub pool_weight_usd_e6: U128,
    pub decimals: u8,
    pub symbol: String,
}

/// Signed-transaction material produced by the MPC network for a payout.
/// Anyone can take this and broadcast it.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct SignedPayout {
    pub kind: String,
    pub chain: Chain,
    /// hex of what was signed: Solana message bytes, or EVM unsigned tx (0x02||rlp)
    pub unsigned: Vec<String>,
    /// MPC signature responses, as returned by the signer (JSON)
    pub signatures: Vec<String>,
    pub requested_at: U64,
    pub signed_at: Option<U64>,
    pub recipient: String,
    pub amounts: Vec<U128>,
    pub path: String,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct Appraisal {
    pub symbol: String,
    pub name: String,
    pub decimals: u8,
    pub image: Option<String>,
    /// value at burial, USD e6
    pub value_usd_e6: U64,
    /// requested ossuary weight, USD e6 (contract clamps to the plot cap)
    pub weight_usd_e6: U64,
    pub death_score: u8,
    pub model_version: String,
    /// required when this burial opens a new plot
    pub plot: Option<PlotBaseline>,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct PlotBaseline {
    pub baseline_mcap_usd: U64,
    pub peak_daily_volume_usd: U64,
    pub weight_cap_usd_e6: U64,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct EvmLogArg {
    pub removed: bool,
    pub log_index: U64,
    pub transaction_index: U64,
    pub transaction_hash: String,
    pub block_hash: String,
    pub block_number: U64,
    pub address: String,
    pub data: String,
    pub topics: Vec<String>,
}

#[near(serializers = [borsh, json])]
#[serde(tag = "kind", rename_all = "lowercase")]
#[derive(Clone, Debug)]
pub enum DepositProof {
    /// The grave's token account and the token's mint, read by the MPC network
    /// after the deposit tx. The mint gives the grave its decimals.
    Solana {
        tx_signature: String,
        token_account: String,
        account_program: String,
        account_data_hex: String,
        mint_data_hex: String,
    },
    /// The ERC-20 Transfer log of the deposit.
    Evm { log: EvmLogArg },
    /// A NEP-141 `ft_transfer_call` into this contract, at this block. NEAR
    /// itself guarantees the tokens arrived. Only `ft_on_transfer` makes one.
    Near { block_height: U64 },
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct BuryArgs {
    pub chain: Chain,
    pub token: String,
    pub origin_owner: String,
    pub nonce: u32,
    pub deposit: DepositProof,
    pub appraisal: Appraisal,
    pub epitaph: Option<String>,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug)]
pub struct PendingBurial {
    pub args: BuryArgs,
    pub path: String,
    pub deposit_key: String,
    pub grave_address: Option<String>,
    pub amount: Option<U128>,
    pub expected_hash: Option<String>,
    pub token_program: Option<String>,
}

#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct EvmGas {
    pub max_fee_per_gas: U128,
    pub max_priority_fee_per_gas: U128,
    pub gas_limit: U64,
}

#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct SolanaFee {
    /// fee payer pubkey (base58); signs the message off-chain, pays fees and rent
    pub fee_payer: String,
    /// recent blockhash (base58)
    pub blockhash: String,
}

/// Wallet signature authorising an owner action, for owners without a NEAR wallet.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct OwnerAuth {
    pub nonce: u64,
    /// Solana: base58 or hex 64-byte ed25519 signature. EVM: 0x hex 65-byte signature.
    pub signature: String,
}

// ------------------------------------------------------------ MPC-read markets

/// A coroner's copy of one Solana account, for the MPC network to confirm.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct AccountSnapshot {
    /// owning program, base58
    pub owner: String,
    pub data: near_sdk::json_types::Base64VecU8,
}

#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StableMint {
    pub mint: String,
    pub decimals: u8,
}

/// A Solana program whose markets the contract reads, and the layout it uses.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VenueProgram {
    pub venue: Venue,
    pub program: String,
}

/// Where SOL's USD price comes from: a Pyth `PriceUpdateV2` account, read by
/// the MPC network in the same request as a SOL-quoted market.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SolUsdFeed {
    /// the Pyth receiver program, which owns every verified price update
    pub receiver: String,
    /// Pyth feed id, hex
    pub feed_id: String,
    pub max_age_secs: u32,
}

/// What the contract accepts as a market: the programs whose layouts it
/// parses, the stablecoins it prices at $1, and its SOL/USD source.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarketConfig {
    pub venues: Vec<VenueProgram>,
    pub stable_mints: Vec<StableMint>,
    /// without one, SOL-quoted markets are refused
    pub sol_usd: Option<SolUsdFeed>,
}

/// A plot's market, fixed by the first MPC-verified reading. From then on the
/// plot only accepts readings of this market, except that a pump.fun bonding
/// curve gives way to the PumpSwap pool its coin graduates into.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolBinding {
    /// the pool, or the bonding curve
    pub pool: String,
    pub venue: Venue,
    pub program: String,
    /// `None` for a bonding curve, which holds its reserves in its own data
    pub token_vault: Option<String>,
    pub quote_vault: Option<String>,
    /// WSOL for SOL
    pub quote_mint: String,
    pub bound_at: U64,
    /// the bonding curve this pool replaced when the coin graduated
    pub migrated_from: Option<String>,
}

/// The latest market reading the MPC network confirmed for a plot.
#[near(serializers = [borsh, json])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarketReading {
    pub liquidity_usd: U64,
    pub price_usd_e18: U128,
    pub market_cap_usd: U64,
    /// the reserves trades price on (virtual reserves included)
    pub token_reserve: U64,
    pub quote_reserve: U64,
    /// the quote that is really there; liquidity counts only this
    pub real_quote_reserve: U64,
    pub supply: U64,
    /// USD per whole quote token, 1e18: 1e18 for a stablecoin, Pyth's low edge for SOL
    pub quote_usd_e18: U128,
    /// the Pyth account SOL was priced from (base58), for a SOL-quoted market
    pub price_feed: Option<String>,
    /// Solana tx the request was anchored to (base58)
    pub anchor_tx: String,
    /// sha256 of the MPC-signed foreign-tx payload
    pub proof_hash: String,
    pub at: U64,
}
