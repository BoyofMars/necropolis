//! MPC-read markets: NEAR MPC as the coroner.
//!
//! For a plot bound to a Solana market, the contract reads the market itself
//! instead of trusting a reported number. The coroner hands the contract its
//! copies of the market's accounts; the contract parses them, prices the token
//! and sends the hash of exactly those accounts to the NEAR MPC network as the
//! expected answer. The reading counts only if the MPC network independently
//! reads the same state.
//!
//! The venue is chosen by the program that owns the market account:
//!
//! | Venue | Accounts the MPC network reads | Reserves |
//! |---|---|---|
//! | Raydium CPMM | pool, token vault, quote vault, mint | vaults minus accrued protocol, fund and creator fees |
//! | Raydium AMM v4 | pool, token vault, quote vault, mint | vaults minus the PnL owed to the protocol |
//! | PumpSwap | pool, token vault, quote vault, mint | quote vault minus waiting fees; trades price on the effective reserves |
//! | pump.fun bonding curve | curve, mint | virtual reserves for the price, the quote actually raised for liquidity |
//!
//! The other side of the market must be an allowlisted stablecoin (priced at
//! $1) or SOL. A SOL-quoted market appends a Pyth `PriceUpdateV2` account for
//! SOL/USD to the same MPC request, and the contract values SOL at the lower
//! edge of Pyth's confidence interval.
//!
//! * **liquidity** = 2 × the real quote reserve × the quote's USD price (a
//!   constant-product pool holds equal value on both sides). A bonding curve
//!   counts only the quote it has actually raised (1×). Virtual reserves
//!   (pump.fun's curve offsets and PumpSwap's boost) move the price but cannot
//!   be withdrawn, so they never count as liquidity.
//! * **price** = quote reserve × the quote's USD price / token reserve,
//! * **market cap** = price × the mint's total supply.
//!
//! The coroner still reports volume and trader counts, which aren't account
//! state. Vault and mint keys come out of data the venue's program wrote, a
//! bonding curve must sit at the token's own program-derived address, and the
//! MPC network reads exactly the keys the contract names. So a coroner can't
//! swap in a different account, and can't replay an old state: MPC reads are
//! live, never older than the anchor transaction's slot.

use crate::foreign::parse_spl_token_account;
use crate::solana::{self, Pubkey};
use near_sdk::near;

/// Anchor discriminator of Raydium CPMM `PoolState` = sha256("account:PoolState")[..8].
pub const CPMM_POOL_DISCRIMINATOR: [u8; 8] = [0xf7, 0xed, 0xe3, 0xf5, 0xd7, 0xc3, 0xde, 0x46];
const CPMM_POOL_MIN_LEN: usize = 413;
/// `status` bit that disables swaps in a CPMM pool.
const CPMM_SWAP_DISABLED: u8 = 1 << 2;

/// Raydium AMM v4 `AmmInfo` has no discriminator; it is the program's only 752-byte account.
const AMM_V4_LEN: usize = 752;

/// PumpSwap `Pool` = sha256("account:Pool")[..8].
pub const PUMP_POOL_DISCRIMINATOR: [u8; 8] = [241, 154, 109, 4, 17, 177, 109, 188];
/// Through `lp_supply`. Later fields were appended by upgrades; older pools are shorter.
const PUMP_POOL_MIN_LEN: usize = 211;

/// pump.fun `BondingCurve` = sha256("account:BondingCurve")[..8].
pub const PUMP_CURVE_DISCRIMINATOR: [u8; 8] = [23, 183, 248, 55, 96, 216, 172, 96];
/// Through `complete`. Later fields were appended by upgrades; older curves are shorter.
const PUMP_CURVE_MIN_LEN: usize = 49;

/// Pyth `PriceUpdateV2` = sha256("account:PriceUpdateV2")[..8].
pub const PYTH_PRICE_UPDATE_DISCRIMINATOR: [u8; 8] = [0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
/// How far a Pyth publish time may run ahead of the NEAR block clock.
const PRICE_CLOCK_SKEW_SECS: u64 = 60;

const E18: u128 = 1_000_000_000_000_000_000;

pub fn wsol_mint() -> Pubkey {
    solana::b58("So11111111111111111111111111111111111111112").unwrap()
}

/// Where a token trades. Each venue has its own account layout.
#[near(serializers = [borsh, json])]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Venue {
    RaydiumCpmm,
    RaydiumAmmV4,
    PumpSwap,
    PumpCurve,
}

fn key_at(d: &[u8], at: usize) -> [u8; 32] {
    let mut k = [0u8; 32];
    k.copy_from_slice(&d[at..at + 32]);
    k
}

fn u64_at(d: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..at + 8]);
    u64::from_le_bytes(b)
}

fn i128_at(d: &[u8], at: usize) -> i128 {
    let mut b = [0u8; 16];
    b.copy_from_slice(&d[at..at + 16]);
    i128::from_le_bytes(b)
}

// ------------------------------------------------------------------ pools

/// A two-sided pool, the same shape for every venue. Index 0 and 1 follow the
/// pool's own order (mint A/B, coin/pc, base/quote).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub mints: [Pubkey; 2],
    pub vaults: [Pubkey; 2],
    /// decimals the pool records, if it records them
    pub decimals: [Option<u8>; 2],
    /// vault balance that is not reserve: fees or PnL waiting to be paid out
    pub held_back: [u64; 2],
    /// virtual reserve the pool prices trades with but nobody can withdraw
    pub boost: [u64; 2],
    pub swappable: bool,
}

/// Raydium CPMM `PoolState` (offsets from raydium-sdk-v2 `CpmmPoolInfoLayout`).
/// A pool that has not reached its `open_time` takes no swaps yet; anyone can
/// create one at any price, so it is refused rather than read.
pub fn parse_cpmm_pool(d: &[u8], now_secs: u64) -> Result<Pair, &'static str> {
    if d.len() < CPMM_POOL_MIN_LEN || d[..8] != CPMM_POOL_DISCRIMINATOR {
        return Err("not a Raydium CPMM pool account");
    }
    if u64_at(d, 373) > now_secs {
        return Err("this pool has not opened for trading yet");
    }
    let sum = |a: u64, b: u64, c: u64| a.checked_add(b).and_then(|x| x.checked_add(c)).ok_or("pool fee counters overflow");
    Ok(Pair {
        mints: [key_at(d, 168), key_at(d, 200)],
        vaults: [key_at(d, 72), key_at(d, 104)],
        decimals: [Some(d[331]), Some(d[332])],
        // protocol + fund + creator fees held in each vault
        held_back: [sum(u64_at(d, 341), u64_at(d, 357), u64_at(d, 397))?, sum(u64_at(d, 349), u64_at(d, 365), u64_at(d, 405))?],
        boost: [0, 0],
        swappable: d[329] & CPMM_SWAP_DISABLED == 0,
    })
}

/// Raydium AMM v4 `AmmInfo` (offsets from raydium-sdk-v2 `liquidityStateV4Layout`).
/// Swaps price on `vault − need_take_pnl` (raydium-amm
/// `calc_total_without_take_pnl_no_orderbook`), and only in the statuses where
/// `AmmStatus::swap_permission` is true.
pub fn parse_amm_v4(d: &[u8], now_secs: u64) -> Result<Pair, &'static str> {
    if d.len() != AMM_V4_LEN {
        return Err("not a Raydium AMM v4 pool account");
    }
    let swappable = match u64_at(d, 0) {
        1 | 6 => true,                     // Initialized, SwapOnly
        7 => u64_at(d, 224) <= now_secs,   // WaitingTrade: swaps open at pool_open_time
        2..=5 => false,                    // Disabled, WithdrawOnly, LiquidityOnly, OrderBookOnly
        _ => return Err("not a Raydium AMM v4 pool account"),
    };
    let decimals = |at: usize| u8::try_from(u64_at(d, at)).map_err(|_| "pool decimals out of range");
    Ok(Pair {
        mints: [key_at(d, 400), key_at(d, 432)],
        vaults: [key_at(d, 336), key_at(d, 368)],
        decimals: [Some(decimals(32)?), Some(decimals(40)?)],
        held_back: [u64_at(d, 192), u64_at(d, 200)],
        boost: [0, 0],
        swappable,
    })
}

/// PumpSwap `Pool` (pump-public-docs `idl/pump_amm.json`). Trades price on the
/// effective quote reserves, `quote vault + virtual_quote_reserves`, where
/// `virtual_quote_reserves = boost − protocol_fees − creator_fees` and may be
/// negative. Fields an older pool lacks read as zero.
pub fn parse_pump_pool(d: &[u8]) -> Result<Pair, &'static str> {
    if d.len() < PUMP_POOL_MIN_LEN || d[..8] != PUMP_POOL_DISCRIMINATOR {
        return Err("not a PumpSwap pool account");
    }
    let u64_or_zero = |at: usize| if d.len() >= at + 8 { u64_at(d, at) } else { 0 };
    let virtual_quote = if d.len() >= 261 { i128_at(d, 245) } else { 0 };
    let waiting_fees = u64_or_zero(271).checked_add(u64_or_zero(279)).ok_or("pool fee counters overflow")?;
    let boost = virtual_quote.checked_add(waiting_fees as i128).ok_or("pool boost out of range")?;
    let boost = u64::try_from(boost).map_err(|_| "pool reports a negative boost")?;
    Ok(Pair {
        mints: [key_at(d, 43), key_at(d, 75)],
        vaults: [key_at(d, 139), key_at(d, 171)],
        decimals: [None, None],
        held_back: [0, waiting_fees],
        boost: [0, boost],
        swappable: true,
    })
}

// ---------------------------------------------------------- bonding curve

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PumpCurve {
    pub virtual_token: u64,
    pub virtual_quote: u64,
    pub real_token: u64,
    pub real_quote: u64,
    pub total_supply: u64,
    pub complete: bool,
    /// `None` for SOL: the field is absent or `Pubkey::default()`
    pub quote_mint: Option<Pubkey>,
}

/// pump.fun `BondingCurve` (pump-public-docs `idl/pump.json`). Fields an older
/// curve lacks read as zero, so an old curve is SOL-paired.
pub fn parse_pump_curve(d: &[u8]) -> Result<PumpCurve, &'static str> {
    if d.len() < PUMP_CURVE_MIN_LEN || d[..8] != PUMP_CURVE_DISCRIMINATOR {
        return Err("not a pump.fun bonding curve account");
    }
    let quote = if d.len() >= 115 { key_at(d, 83) } else { [0u8; 32] };
    Ok(PumpCurve {
        virtual_token: u64_at(d, 8),
        virtual_quote: u64_at(d, 16),
        real_token: u64_at(d, 24),
        real_quote: u64_at(d, 32),
        total_supply: u64_at(d, 40),
        complete: d[48] != 0,
        quote_mint: (quote != [0u8; 32]).then_some(quote),
    })
}

/// The PumpSwap pool pump.fun's `migrate` creates when a coin graduates:
/// `["pool", 0u16, pool_authority, mint, quote]` under PumpSwap, where
/// `pool_authority = ["pool-authority", mint]` under pump.fun. Only pump.fun
/// can sign as that authority, so a pool at this address exists only if the
/// coin's bonding curve completed and migrated.
pub fn migration_pool(token_mint: &Pubkey, quote_mint: &Pubkey, curve_program: &Pubkey, pump_swap_program: &Pubkey) -> Option<Pubkey> {
    let (authority, _) = solana::find_program_address(&[b"pool-authority".as_slice(), token_mint.as_slice()], curve_program)?;
    let index = 0u16.to_le_bytes();
    let seeds = [b"pool".as_slice(), index.as_slice(), authority.as_slice(), token_mint.as_slice(), quote_mint.as_slice()];
    solana::find_program_address(&seeds, pump_swap_program).map(|(pool, _)| pool)
}

// ------------------------------------------------------------- SOL / USD

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PythPrice {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    /// `VerificationLevel::Full`: two thirds of the Wormhole guardians signed
    pub fully_verified: bool,
}

/// Pyth `PriceUpdateV2` (pyth_solana_receiver_sdk `price_update.rs`):
/// discriminator, write authority, a Borsh `VerificationLevel` (`Partial
/// { num_signatures }` = 2 bytes, `Full` = 1 byte), then the `PriceFeedMessage`.
pub fn parse_pyth_price_update(d: &[u8]) -> Result<PythPrice, &'static str> {
    if d.len() < 41 || d[..8] != PYTH_PRICE_UPDATE_DISCRIMINATOR {
        return Err("not a Pyth price update account");
    }
    let (m, fully_verified) = match d[40] {
        0 => (42, false),
        1 => (41, true),
        _ => return Err("unknown Pyth verification level"),
    };
    // feed_id, price, conf, exponent, publish_time, prev_publish_time, ema_price, ema_conf
    if d.len() < m + 84 {
        return Err("truncated Pyth price update");
    }
    let mut exponent = [0u8; 4];
    exponent.copy_from_slice(&d[m + 48..m + 52]);
    Ok(PythPrice {
        feed_id: key_at(d, m),
        price: u64_at(d, m + 32) as i64,
        conf: u64_at(d, m + 40),
        exponent: i32::from_le_bytes(exponent),
        publish_time: u64_at(d, m + 52) as i64,
        fully_verified,
    })
}

/// The SOL/USD price source the contract accepts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SolFeed {
    /// the Pyth receiver program, which owns every verified price update
    pub owner: Pubkey,
    pub feed_id: [u8; 32],
    pub max_age_secs: u64,
    /// the one account prices come from: Pyth's sponsored feed for `feed_id`
    pub account: Pubkey,
}

/// Pyth's push oracle program, under which the sponsored price feeds live.
pub fn pyth_push_oracle() -> Pubkey {
    solana::b58("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT").unwrap()
}

/// The price feed account Pyth keeps updated for `feed_id` (shard 0):
/// `[0u16, feed_id]` under the push oracle. Anyone can post a verified update
/// to an account of their own, so only this one is read.
pub fn sponsored_feed_account(feed_id: &[u8; 32]) -> Option<Pubkey> {
    let shard = 0u16.to_le_bytes();
    solana::find_program_address(&[shard.as_slice(), feed_id.as_slice()], &pyth_push_oracle()).map(|(k, _)| k)
}

/// USD per whole SOL, 1e18, from a fully verified, fresh Pyth update: the
/// lower edge of the confidence interval, so SOL is never overvalued.
pub fn sol_usd_e18(owner: &Pubkey, data: &[u8], feed: &SolFeed, now_secs: u64) -> Result<u128, &'static str> {
    if *owner != feed.owner {
        return Err("price account is not owned by the Pyth receiver");
    }
    let p = parse_pyth_price_update(data)?;
    if !p.fully_verified {
        return Err("Pyth update is only partially verified");
    }
    if p.feed_id != feed.feed_id {
        return Err("price account is not the SOL/USD feed");
    }
    let published = u64::try_from(p.publish_time).map_err(|_| "Pyth publish time out of range")?;
    if published > now_secs.saturating_add(PRICE_CLOCK_SKEW_SECS) {
        return Err("Pyth update is from the future");
    }
    if now_secs.saturating_sub(published) > feed.max_age_secs {
        return Err("Pyth SOL/USD price is stale");
    }
    let price = u64::try_from(p.price).map_err(|_| "Pyth price is negative")?;
    let floor = price.checked_sub(p.conf).filter(|f| *f > 0).ok_or("Pyth confidence interval reaches zero")?;
    let scale = 18i32.checked_add(p.exponent).ok_or("Pyth exponent out of range")?;
    if scale >= 0 {
        (floor as u128).checked_mul(pow10(scale as u32)?).ok_or("Pyth price out of range")
    } else {
        Ok(floor as u128 / pow10(scale.unsigned_abs())?)
    }
}

// ------------------------------------------------------------------- mint

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mint {
    pub supply: u64,
    pub decimals: u8,
    /// someone can still mint more, so `supply` can change at will
    pub mintable: bool,
}

/// SPL Token / Token-2022 mint base layout (82 bytes): a `COption` mint
/// authority (u32 tag, key), supply, decimals, initialised.
pub fn parse_mint(d: &[u8]) -> Result<Mint, &'static str> {
    if d.len() < 82 || d[45] != 1 {
        return Err("not an initialised SPL mint");
    }
    let mintable = match d[0..4] {
        [0, 0, 0, 0] => false,
        [1, 0, 0, 0] => true,
        _ => return Err("not an initialised SPL mint"),
    };
    Ok(Mint { supply: u64_at(d, 36), decimals: d[44], mintable })
}

// ------------------------------------------------------------------- math

fn pow10(n: u32) -> Result<u128, &'static str> {
    10u128.checked_pow(n).ok_or("decimals out of range")
}

/// floor(a × b / d) through a 256-bit product. `None` when `d` is zero or the
/// result does not fit in a u128.
pub fn mul_div(a: u128, b: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    const LO: u128 = u64::MAX as u128;
    let (a1, a0) = (a >> 64, a & LO);
    let (b1, b0) = (b >> 64, b & LO);
    let p00 = a0 * b0;
    let p01 = a0 * b1;
    let p10 = a1 * b0;
    let p11 = a1 * b1;
    let mid = (p00 >> 64) + (p01 & LO) + (p10 & LO);
    let lo = (p00 & LO) | (mid << 64);
    let hi = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
    if hi >= d {
        return None;
    }
    // restoring long division of (hi, lo) by d; the remainder stays below d
    let mut rem = hi;
    let mut q = 0u128;
    for i in (0..128).rev() {
        let carry = rem >> 127;
        rem = (rem << 1) | ((lo >> i) & 1);
        q <<= 1;
        if carry == 1 || rem >= d {
            rem = rem.wrapping_sub(d);
            q |= 1;
        }
    }
    Some(q)
}

/// Raw reserves, in base units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reserves {
    /// the token reserve trades price on
    pub token: u64,
    /// the quote reserve trades price on (may include virtual reserve)
    pub quote: u64,
    /// the quote that is really there
    pub real_quote: u64,
    /// how many sides of value liquidity counts: 2 for a pool, 1 for a bonding curve
    pub sides: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reading {
    pub liquidity_usd: u64,
    pub price_usd_e18: u128,
    pub market_cap_usd: u64,
    pub token_reserve: u64,
    pub quote_reserve: u64,
    pub real_quote_reserve: u64,
    pub supply: u64,
    /// USD per whole quote token, 1e18: 1e18 for a stablecoin, Pyth's for SOL
    pub quote_usd_e18: u128,
}

/// Price a market in integers, all rounding down.
pub fn compute_reading(r: Reserves, token_decimals: u8, quote_decimals: u8, quote_usd_e18: u128, supply: u64) -> Result<Reading, &'static str> {
    if r.token == 0 || r.quote == 0 {
        return Err("the pool is empty");
    }
    let td = pow10(token_decimals as u32)?;
    let qd = pow10(quote_decimals as u32)?;
    let liquid = r.real_quote as u128 * r.sides as u128;
    let liquidity = mul_div(liquid, quote_usd_e18, qd.checked_mul(E18).ok_or("decimals out of range")?).ok_or("liquidity out of range")?;
    // USD per whole token = (quote / 10^qd) × quote price ÷ (token / 10^td)
    let price = mul_div(
        (r.quote as u128).checked_mul(td).ok_or("decimals out of range")?,
        quote_usd_e18,
        (r.token as u128).checked_mul(qd).ok_or("decimals out of range")?,
    )
    .ok_or("price out of range")?;
    let mcap = mul_div(price, supply as u128, td.checked_mul(E18).ok_or("decimals out of range")?).ok_or("market cap out of range")?;
    Ok(Reading {
        liquidity_usd: u64::try_from(liquidity).map_err(|_| "liquidity out of range")?,
        price_usd_e18: price,
        market_cap_usd: u64::try_from(mcap).unwrap_or(u64::MAX),
        token_reserve: r.token,
        quote_reserve: r.quote,
        real_quote_reserve: r.real_quote,
        supply,
        quote_usd_e18,
    })
}

// ---------------------------------------------------------------- prepare

/// What the contract accepts as a market.
pub struct Rules<'a> {
    /// owner program → venue
    pub venues: &'a [(Pubkey, Venue)],
    /// stablecoins priced at $1, with their decimals
    pub stables: &'a [(Pubkey, u8)],
    /// SOL/USD source; without one, SOL-quoted markets are refused
    pub sol_feed: Option<SolFeed>,
    pub now_secs: u64,
    /// refuse a token whose mint authority can still print supply (mainnet):
    /// its market cap would be whatever the authority makes it
    pub refuse_mintable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Quote {
    Stable,
    Sol,
}

fn quote_kind(mint: &Pubkey, rules: &Rules) -> Result<(Quote, u8), &'static str> {
    if *mint == wsol_mint() {
        return Ok((Quote::Sol, 9));
    }
    match rules.stables.iter().find(|(m, _)| m == mint) {
        Some((_, d)) => Ok((Quote::Stable, *d)),
        None => Err("the pool's other side is not an allowlisted stablecoin or SOL"),
    }
}

/// The quote's USD price, and the price account to read alongside the market.
fn quote_price(quote: Quote, rest: &[(Pubkey, Vec<u8>)], price_key: Option<Pubkey>, rules: &Rules) -> Result<(u128, Option<Pubkey>), &'static str> {
    match quote {
        Quote::Stable => Ok((E18, None)),
        Quote::Sol => {
            let feed = rules.sol_feed.as_ref().ok_or("SOL-quoted markets need a SOL/USD feed")?;
            let key = price_key.ok_or("a SOL-quoted market needs the SOL/USD feed account")?;
            if key != feed.account {
                return Err("the price account is not Pyth's sponsored SOL/USD feed");
            }
            let (owner, data) = rest.first().ok_or("missing the SOL/USD feed account")?;
            Ok((sol_usd_e18(owner, data, feed, rules.now_secs)?, Some(key)))
        }
    }
}

fn require_token_program(owner: &Pubkey) -> Result<(), &'static str> {
    if *owner == solana::token_program() || *owner == solana::token_2022_program() {
        Ok(())
    } else {
        Err("vault or mint is not an SPL token account")
    }
}

/// The token's mint, checked against the plot and the rules.
fn read_mint(data: &[u8], token_decimals: u8, rules: &Rules) -> Result<Mint, &'static str> {
    let mint = parse_mint(data)?;
    if mint.decimals != token_decimals {
        return Err("mint decimals mismatch");
    }
    if rules.refuse_mintable && mint.mintable {
        return Err("the token still has a mint authority, so its supply and market cap can be changed at will");
    }
    Ok(mint)
}

/// Everything the contract needs to send one MPC request and apply its result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Prepared {
    pub venue: Venue,
    /// the accounts the MPC network reads, in order: the market's, then the
    /// SOL/USD feed when the quote is SOL
    pub keys: Vec<Pubkey>,
    /// WSOL for SOL, including a SOL-paired bonding curve
    pub quote_mint: Pubkey,
    pub token_vault: Option<Pubkey>,
    pub quote_vault: Option<Pubkey>,
    /// the Pyth account SOL was priced from, for a SOL-quoted market
    pub price_feed: Option<Pubkey>,
    pub reading: Reading,
}

/// Validate the coroner's copies of a market's accounts and compute the reading.
/// `accounts` = (owner program, data), in the order of [`Prepared::keys`]: a
/// pool reads [pool, token vault, quote vault, token mint], a bonding curve
/// reads [curve, token mint], and a SOL-quoted market appends the SOL/USD feed
/// (whose key is `price_key`).
pub fn prepare(
    token_mint: Pubkey,
    token_decimals: u8,
    market_key: Pubkey,
    price_key: Option<Pubkey>,
    accounts: &[(Pubkey, Vec<u8>)],
    rules: &Rules,
) -> Result<Prepared, &'static str> {
    let (owner, _) = accounts.first().ok_or("no market accounts")?;
    let venue = rules
        .venues
        .iter()
        .find(|(program, _)| program == owner)
        .map(|(_, v)| *v)
        .ok_or("pool is not owned by an allowlisted AMM program")?;
    match venue {
        Venue::PumpCurve => prepare_curve(token_mint, token_decimals, market_key, price_key, accounts, rules),
        _ => prepare_pool(venue, token_mint, token_decimals, market_key, price_key, accounts, rules),
    }
}

fn prepare_pool(
    venue: Venue,
    token_mint: Pubkey,
    token_decimals: u8,
    pool_key: Pubkey,
    price_key: Option<Pubkey>,
    accounts: &[(Pubkey, Vec<u8>)],
    rules: &Rules,
) -> Result<Prepared, &'static str> {
    let pool_data = &accounts[0].1;
    let pair = match venue {
        Venue::RaydiumCpmm => parse_cpmm_pool(pool_data, rules.now_secs)?,
        Venue::RaydiumAmmV4 => parse_amm_v4(pool_data, rules.now_secs)?,
        Venue::PumpSwap => parse_pump_pool(pool_data)?,
        Venue::PumpCurve => return Err("a bonding curve is not a pool"),
    };
    if !pair.swappable {
        return Err("swaps are disabled in this pool");
    }
    let (t, q) = if pair.mints[0] == token_mint {
        (0, 1)
    } else if pair.mints[1] == token_mint {
        (1, 0)
    } else {
        return Err("pool does not trade this token");
    };
    let quote_mint = pair.mints[q];
    let (quote, quote_decimals) = quote_kind(&quote_mint, rules)?;
    if pair.decimals[q].is_some_and(|d| d != quote_decimals) {
        return Err("quote decimals mismatch");
    }
    if pair.decimals[t].is_some_and(|d| d != token_decimals) {
        return Err("pool reports different token decimals");
    }
    let expected = if quote == Quote::Sol { 5 } else { 4 };
    if accounts.len() != expected {
        return Err(if quote == Quote::Sol {
            "expected five accounts: pool, token vault, quote vault, mint, SOL/USD feed"
        } else {
            "expected four accounts: pool, token vault, quote vault, mint"
        });
    }
    let [(tv_owner, tv_data), (qv_owner, qv_data), (mint_owner, mint_data)] = &accounts[1..4] else {
        return Err("expected four accounts: pool, token vault, quote vault, mint");
    };
    for owner in [tv_owner, qv_owner, mint_owner] {
        require_token_program(owner)?;
    }
    let tv = parse_spl_token_account(tv_data)?;
    let qv = parse_spl_token_account(qv_data)?;
    if tv.mint != token_mint || qv.mint != quote_mint {
        return Err("vault holds a different mint than the pool says");
    }
    let mint = read_mint(mint_data, token_decimals, rules)?;
    let real_token = tv.amount.checked_sub(pair.held_back[t]).ok_or("token vault below accrued fees")?;
    let real_quote = qv.amount.checked_sub(pair.held_back[q]).ok_or("quote vault below accrued fees")?;
    let reserves = Reserves {
        token: real_token.checked_add(pair.boost[t]).ok_or("reserves out of range")?,
        quote: real_quote.checked_add(pair.boost[q]).ok_or("reserves out of range")?,
        real_quote,
        sides: 2,
    };
    let (quote_usd, price_account) = quote_price(quote, &accounts[4..], price_key, rules)?;
    let reading = compute_reading(reserves, token_decimals, quote_decimals, quote_usd, mint.supply)?;
    let mut keys = vec![pool_key, pair.vaults[t], pair.vaults[q], token_mint];
    keys.extend(price_account);
    Ok(Prepared {
        venue,
        keys,
        quote_mint,
        token_vault: Some(pair.vaults[t]),
        quote_vault: Some(pair.vaults[q]),
        price_feed: price_account,
        reading,
    })
}

fn prepare_curve(
    token_mint: Pubkey,
    token_decimals: u8,
    curve_key: Pubkey,
    price_key: Option<Pubkey>,
    accounts: &[(Pubkey, Vec<u8>)],
    rules: &Rules,
) -> Result<Prepared, &'static str> {
    let (program, curve_data) = &accounts[0];
    // The curve carries no mint; its address does: ["bonding-curve", mint].
    let (address, _) =
        solana::find_program_address(&[b"bonding-curve".as_slice(), token_mint.as_slice()], program).ok_or("no bonding curve address")?;
    if address != curve_key {
        return Err("not this token's bonding curve");
    }
    let curve = parse_pump_curve(curve_data)?;
    if curve.complete {
        return Err("this bonding curve has graduated: bind the token's AMM pool");
    }
    let quote_mint = curve.quote_mint.unwrap_or_else(wsol_mint);
    let (quote, quote_decimals) = quote_kind(&quote_mint, rules)?;
    let expected = if quote == Quote::Sol { 3 } else { 2 };
    if accounts.len() != expected {
        return Err(if quote == Quote::Sol {
            "expected three accounts: bonding curve, mint, SOL/USD feed"
        } else {
            "expected two accounts: bonding curve, mint"
        });
    }
    let (mint_owner, mint_data) = &accounts[1];
    require_token_program(mint_owner)?;
    let mint = read_mint(mint_data, token_decimals, rules)?;
    let reserves = Reserves { token: curve.virtual_token, quote: curve.virtual_quote, real_quote: curve.real_quote, sides: 1 };
    let (quote_usd, price_account) = quote_price(quote, &accounts[2..], price_key, rules)?;
    let reading = compute_reading(reserves, token_decimals, quote_decimals, quote_usd, mint.supply)?;
    let mut keys = vec![curve_key, token_mint];
    keys.extend(price_account);
    Ok(Prepared { venue: Venue::PumpCurve, keys, quote_mint, token_vault: None, quote_vault: None, price_feed: price_account, reading })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use near_sdk::env;
    use near_sdk::serde_json::{self, Value};

    pub struct LiveAccount {
        pub key: [u8; 32],
        pub owner: [u8; 32],
        pub data: Vec<u8>,
    }
    pub struct LiveMarket {
        pub anchor: [u8; 64],
        pub accounts: Vec<LiveAccount>,
    }

    fn h(s: &str) -> Vec<u8> {
        hex::decode(s).unwrap()
    }
    fn h32(s: &str) -> [u8; 32] {
        h(s).try_into().unwrap()
    }
    fn b(s: &str) -> Pubkey {
        solana::b58(s).unwrap()
    }

    /// The $NGMI/tUSDC CPMM pool on Solana devnet as the MPC network read it on
    /// 2026-11-10: [pool 9qdP4ijx…, NGMI vault FayW2tRE…, tUSDC vault 7hfxvLzH…, NGMI mint].
    pub fn live_market() -> LiveMarket {
        let token_program = "06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9";
        let mut pool = h("f7ede3f5d7c3de4640ccefb95c1e29767b6e03168559a0b8f829d878b619470933ee8a4a48763c8c30f45e15d478e55e77721685787fcefaa16a8741f21ede5ed0c0f8a02a8f0d0cd8b7ab4743e1db2070526f993652dcd75e597aa726d51095d38fb941ffd406036391692aa873bf39e8b9edecc954ecad6e02cb7847b91d0a987455f56594145bb2affa287b9ad6338fecba705b569cb6cca53b9f6992a30d6bd04f463bed3ef808bff674cfa2d70f45e6546cd398d046ebf0644850ee3b623bad0f569119b29427e6ba2c51def00fc415ad3fe473816e3944d9e2d5bcb2a2fcc2a8d2280ca33906ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a906ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a911e70b378753f0fd10fd0c58a28c385e703a18b6f4032f7ddf0c19994784390cff00090606ae7264b55800000000000000000000000000000000000000000000000000000000000000000000006c25f36a00000000b504");
        pool.resize(637, 0); // the remainder of the account is zero padding
        LiveMarket {
            anchor: h("8413cb7e500b2123ca7e478b8ec8059eaa82ba6f8e91745152a8b512c6cb09ec8062aa1ce8244a1b745031502987a21d2d89aa324005b6c27e6180b007dee80a").try_into().unwrap(),
            accounts: vec![
                LiveAccount {
                    key: h32("8352827c9e269a87bf057efd5bb97ab40228420b05f1102ad28f762defd035f5"),
                    owner: h32("b89899792dca5234796fe77462b031df463f5ffeae367c5c0ffb246e1cb7ce0c"),
                    data: pool,
                },
                LiveAccount {
                    key: h32("d8b7ab4743e1db2070526f993652dcd75e597aa726d51095d38fb941ffd40603"),
                    owner: h32(token_program),
                    data: h("08bff674cfa2d70f45e6546cd398d046ebf0644850ee3b623bad0f569119b294ab53ab772724caf0b6a150d55ce2c8cf302e51a1aeafcac5428c9a7433d9f72a002e2afd13b80100000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"),
                },
                LiveAccount {
                    key: h32("6391692aa873bf39e8b9edecc954ecad6e02cb7847b91d0a987455f56594145b"),
                    owner: h32(token_program),
                    data: h("27e6ba2c51def00fc415ad3fe473816e3944d9e2d5bcb2a2fcc2a8d2280ca339ab53ab772724caf0b6a150d55ce2c8cf302e51a1aeafcac5428c9a7433d9f72a00a3e11100000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"),
                },
                LiveAccount {
                    key: h32("08bff674cfa2d70f45e6546cd398d046ebf0644850ee3b623bad0f569119b294"),
                    owner: h32(token_program),
                    data: h("0100000030f45e15d478e55e77721685787fcefaa16a8741f21ede5ed0c0f8a02a8f0d0c002ebf70d60002000601000000000000000000000000000000000000000000000000000000000000000000000000"),
                },
            ],
        }
    }

    fn snapshot(accounts: &[LiveAccount]) -> Vec<([u8; 32], Vec<u8>)> {
        accounts.iter().map(|a| (a.owner, a.data.clone())).collect()
    }

    /// A Solana mainnet snapshot from `contract/fixtures/mainnet/`, accounts in
    /// the order the contract reads them.
    fn mainnet(json: &str) -> Vec<LiveAccount> {
        let v: Value = serde_json::from_str(json).unwrap();
        v["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| LiveAccount {
                key: b(a["key"].as_str().unwrap()),
                owner: b(a["owner"].as_str().unwrap()),
                data: h(a["data"].as_str().unwrap()),
            })
            .collect()
    }
    /// `contract/fixtures/mainnet/<name>.json`
    pub(crate) fn fixture(name: &str) -> Vec<LiveAccount> {
        mainnet(match name {
            "pyth_sol_usd" => include_str!("../fixtures/mainnet/pyth_sol_usd.json"),
            "pump_curve_live" => include_str!("../fixtures/mainnet/pump_curve_live.json"),
            "pump_curve_graduated" => include_str!("../fixtures/mainnet/pump_curve_graduated.json"),
            "pumpswap_sol" => include_str!("../fixtures/mainnet/pumpswap_sol.json"),
            "pumpswap_custom_quote" => include_str!("../fixtures/mainnet/pumpswap_custom_quote.json"),
            "raydium_v4_sol_usdc" => include_str!("../fixtures/mainnet/raydium_v4_sol_usdc.json"),
            "raydium_v4_meme_sol" => include_str!("../fixtures/mainnet/raydium_v4_meme_sol.json"),
            _ => panic!("no mainnet fixture named {name}"),
        })
    }

    const TUSDC: &str = "27e6ba2c51def00fc415ad3fe473816e3944d9e2d5bcb2a2fcc2a8d2280ca339";
    const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const CPMM: &str = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
    const AMM_V4: &str = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
    const PUMP_SWAP: &str = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
    const PUMP: &str = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
    const PYTH_RECEIVER: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
    const SOL_USD_FEED: &str = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
    /// publish time of the Pyth fixture
    const PUBLISHED: u64 = 1_796_586_553;
    /// (6169380773 − 1547087) × 10^(18 − 8): Pyth's price minus its confidence
    const SOL_USD_E18: u128 = 61_678_336_860_000_000_000;

    fn mainnet_venues() -> Vec<(Pubkey, Venue)> {
        vec![(b(CPMM), Venue::RaydiumCpmm), (b(AMM_V4), Venue::RaydiumAmmV4), (b(PUMP_SWAP), Venue::PumpSwap), (b(PUMP), Venue::PumpCurve)]
    }
    fn sol_feed() -> SolFeed {
        let feed_id = h32(SOL_USD_FEED);
        SolFeed { owner: b(PYTH_RECEIVER), feed_id, max_age_secs: 600, account: sponsored_feed_account(&feed_id).unwrap() }
    }
    fn rules<'a>(venues: &'a [(Pubkey, Venue)], stables: &'a [(Pubkey, u8)]) -> Rules<'a> {
        // the devnet NGMI mint keeps its authority; mainnet refusal is tested through the contract
        Rules { venues, stables, sol_feed: Some(sol_feed()), now_secs: PUBLISHED + 30, refuse_mintable: false }
    }

    // Finding 10 of the v2 review: the price account is pinned, not chosen.
    #[test]
    fn the_sponsored_sol_usd_feed_is_the_one_pyth_keeps_updated() {
        // the address Pyth lists for SOL/USD on every Solana cluster, and the account in the fixture
        assert_eq!(solana::to_b58(&sponsored_feed_account(&h32(SOL_USD_FEED)).unwrap()), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
        assert_eq!(fixture("pyth_sol_usd")[0].key, sol_feed().account);
    }

    // Finding 11 of the v2 review: a live mint authority is read, and refused on mainnet.
    #[test]
    fn a_mint_authority_is_read_from_the_mint() {
        let mut d = fixture("pumpswap_sol")[3].data.clone();
        assert!(!parse_mint(&d).unwrap().mintable, "pump.fun revokes the mint authority");
        d[0] = 1;
        assert!(parse_mint(&d).unwrap().mintable);
        d[1] = 1;
        assert!(parse_mint(&d).is_err(), "a COption tag is 0 or 1");
    }

    // Finding 1 of the v2 review: a CPMM pool before its open time is not a market yet.
    #[test]
    fn a_cpmm_pool_is_read_only_after_it_opens() {
        let m = live_market();
        let pool = &m.accounts[0].data;
        let open = u64_at(pool, 373);
        assert_eq!(open, 1_794_319_724, "the live NGMI pool's open_time");
        assert!(parse_cpmm_pool(pool, open).is_ok());
        assert_eq!(parse_cpmm_pool(pool, open - 1), Err("this pool has not opened for trading yet"));
    }
    /// the market's accounts followed by the Pyth SOL/USD feed
    fn with_pyth(market: &[LiveAccount]) -> (Vec<([u8; 32], Vec<u8>)>, Pubkey) {
        let pyth = fixture("pyth_sol_usd");
        let mut snap = snapshot(market);
        snap.extend(snapshot(&pyth));
        (snap, pyth[0].key)
    }

    #[test]
    fn discriminators_are_anchor_account_names() {
        assert_eq!(&env::sha256_array(b"account:PoolState")[..8], &CPMM_POOL_DISCRIMINATOR);
        assert_eq!(&env::sha256_array(b"account:Pool")[..8], &PUMP_POOL_DISCRIMINATOR);
        assert_eq!(&env::sha256_array(b"account:BondingCurve")[..8], &PUMP_CURVE_DISCRIMINATOR);
        assert_eq!(&env::sha256_array(b"account:PriceUpdateV2")[..8], &PYTH_PRICE_UPDATE_DISCRIMINATOR);
    }

    #[test]
    fn mul_div_is_exact_past_u128() {
        assert_eq!(mul_div(6, 7, 4), Some(10));
        assert_eq!(mul_div(u128::MAX, u128::MAX, u128::MAX), Some(u128::MAX));
        assert_eq!(mul_div(1 << 127, 4, 8), Some(1 << 126));
        // 10^30 × 10^20 overflows u128 on the way; the quotient doesn't
        assert_eq!(mul_div(10u128.pow(30), 10u128.pow(20), 10u128.pow(25)), Some(10u128.pow(25)));
        assert_eq!(mul_div(u128::MAX, 3, 2), None, "quotient above u128");
        assert_eq!(mul_div(1, 1, 0), None);
        for (a, b, d) in [(123_456_789u128, 987_654_321u128, 1_000_003u128), (u64::MAX as u128, u64::MAX as u128, 7), (999, 1, 1000)] {
            assert_eq!(mul_div(a, b, d), Some(a * b / d));
        }
    }

    #[test]
    fn reading_math() {
        let pool = |token, quote| Reserves { token, quote, real_quote: quote, sides: 2 };
        // 60,000 USDC against 120M tokens (6 dp each), 1B supply: $0.0005, mcap $500k, liquidity $120k
        let r = compute_reading(pool(120_000_000_000_000, 60_000_000_000), 6, 6, E18, 1_000_000_000_000_000).unwrap();
        assert_eq!(r.liquidity_usd, 120_000);
        assert_eq!(r.price_usd_e18, 500_000_000_000_000);
        assert_eq!(r.market_cap_usd, 500_000);
        // 9-decimal token
        let r = compute_reading(pool(2_000_000_000_000_000, 1_000_000_000), 9, 6, E18, 10_000_000_000_000_000).unwrap();
        assert_eq!(r.price_usd_e18, 500_000_000_000_000);
        assert_eq!(r.market_cap_usd, 5_000);
        // 100 SOL at $150 against 1M tokens: liquidity counts both sides of the real SOL only
        let sol = 150 * E18;
        let r = compute_reading(Reserves { token: 1_000_000_000_000, quote: 130_000_000_000, real_quote: 100_000_000_000, sides: 2 }, 6, 9, sol, 1_000_000_000_000).unwrap();
        assert_eq!(r.liquidity_usd, 30_000);
        assert_eq!(r.price_usd_e18, 19_500_000_000_000_000); // 130 SOL × $150 / 1M = $0.0195
        assert!(compute_reading(pool(0, 1), 6, 6, E18, 1).is_err());
    }

    // ------------------------------------------------- Raydium CPMM (devnet)

    #[test]
    fn live_pool_reads_as_dead() {
        let m = live_market();
        let venues = [(m.accounts[0].owner, Venue::RaydiumCpmm)];
        let stables = [(h32(TUSDC), 6)];
        let p = prepare(m.accounts[3].key, 6, m.accounts[0].key, None, &snapshot(&m.accounts), &rules(&venues, &stables)).unwrap();
        assert_eq!(p.venue, Venue::RaydiumCpmm);
        assert_eq!(p.keys, m.accounts.iter().map(|a| a.key).collect::<Vec<_>>(), "vaults come from pool data");
        let r = p.reading;
        assert_eq!(r.quote_reserve, 300_000_000); // 300 tUSDC
        assert_eq!(r.token_reserve, 483_870_968_000_000); // 483.87M NGMI
        assert_eq!(r.liquidity_usd, 600);
        // 300 / 483,870,968 = $0.00000062 per NGMI, the simulated floor
        assert_eq!(r.price_usd_e18, 619_999_999_669);
        assert_eq!(r.supply, 563_870_968_000_000);
        assert_eq!(r.market_cap_usd, 349); // a dead coin
    }

    #[test]
    fn refuses_foreign_programs_and_tokens() {
        let m = live_market();
        let snap = snapshot(&m.accounts);
        let venues = [(m.accounts[0].owner, Venue::RaydiumCpmm)];
        let stables = [(h32(TUSDC), 6)];
        let ok = rules(&venues, &stables);
        let (mint, pool) = (m.accounts[3].key, m.accounts[0].key);
        // pool owned by some other program
        let other = [([9u8; 32], Venue::RaydiumCpmm)];
        assert_eq!(prepare(mint, 6, pool, None, &snap, &rules(&other, &stables)).unwrap_err(), "pool is not owned by an allowlisted AMM program");
        // a pool that doesn't trade the plot's token
        assert_eq!(prepare([7u8; 32], 6, pool, None, &snap, &ok).unwrap_err(), "pool does not trade this token");
        // the other side isn't an allowlisted stablecoin
        assert_eq!(
            prepare(mint, 6, pool, None, &snap, &rules(&venues, &[])).unwrap_err(),
            "the pool's other side is not an allowlisted stablecoin or SOL"
        );
        // a vault copy for the wrong mint
        let mut swapped = snap.clone();
        swapped.swap(1, 2);
        assert_eq!(prepare(mint, 6, pool, None, &swapped, &ok).unwrap_err(), "vault holds a different mint than the pool says");
        // swaps disabled
        let mut frozen = snap.clone();
        frozen[0].1[329] |= CPMM_SWAP_DISABLED;
        assert_eq!(prepare(mint, 6, pool, None, &frozen, &ok).unwrap_err(), "swaps are disabled in this pool");
        // the pool's program, labelled as another venue, fails that venue's layout
        let mislabelled = [(m.accounts[0].owner, Venue::PumpSwap)];
        assert_eq!(prepare(mint, 6, pool, None, &snap, &rules(&mislabelled, &stables)).unwrap_err(), "not a PumpSwap pool account");
    }

    #[test]
    fn accrued_fees_are_not_liquidity() {
        let m = live_market();
        let mut snap = snapshot(&m.accounts);
        // 100 tUSDC of protocol fees sitting in the tUSDC (mint B) vault
        snap[0].1[349..357].copy_from_slice(&100_000_000u64.to_le_bytes());
        let venues = [(m.accounts[0].owner, Venue::RaydiumCpmm)];
        let stables = [(h32(TUSDC), 6)];
        let p = prepare(m.accounts[3].key, 6, m.accounts[0].key, None, &snap, &rules(&venues, &stables)).unwrap();
        assert_eq!(p.reading.quote_reserve, 200_000_000);
        assert_eq!(p.reading.liquidity_usd, 400);
    }

    // ---------------------------------------------------------- Pyth SOL/USD

    #[test]
    fn pyth_sol_usd_takes_the_low_edge_of_a_fresh_full_update() {
        let pyth = fixture("pyth_sol_usd");
        let (owner, data) = (pyth[0].owner, &pyth[0].data);
        let p = parse_pyth_price_update(data).unwrap();
        assert!(p.fully_verified);
        assert_eq!(p.feed_id, h32(SOL_USD_FEED));
        assert_eq!((p.price, p.conf, p.exponent, p.publish_time), (6_169_380_773, 1_547_087, -8, PUBLISHED as i64));
        let feed = sol_feed();
        assert_eq!(sol_usd_e18(&owner, data, &feed, PUBLISHED + 30), Ok(SOL_USD_E18)); // $61.678
        assert_eq!(sol_usd_e18(&owner, data, &feed, PUBLISHED + 601), Err("Pyth SOL/USD price is stale"));
        assert_eq!(sol_usd_e18(&owner, data, &feed, PUBLISHED - 61), Err("Pyth update is from the future"));
        assert_eq!(sol_usd_e18(&[1u8; 32], data, &feed, PUBLISHED), Err("price account is not owned by the Pyth receiver"));
        let mut other = feed;
        other.feed_id[0] ^= 1;
        assert_eq!(sol_usd_e18(&owner, data, &other, PUBLISHED), Err("price account is not the SOL/USD feed"));
        let mut partial = data.clone();
        partial[40] = 0; // VerificationLevel::Partial
        assert_eq!(sol_usd_e18(&owner, &partial, &feed, PUBLISHED), Err("Pyth update is only partially verified"));
        let mut wide = data.clone();
        wide[41 + 40..41 + 48].copy_from_slice(&6_169_380_773u64.to_le_bytes()); // conf = price
        assert_eq!(sol_usd_e18(&owner, &wide, &feed, PUBLISHED), Err("Pyth confidence interval reaches zero"));
    }

    // ------------------------------------------------- pump.fun bonding curve

    #[test]
    fn live_bonding_curve_prices_on_virtual_reserves_and_counts_real_sol() {
        let curve = fixture("pump_curve_live");
        let venues = mainnet_venues();
        let (snap, pyth) = with_pyth(&curve);
        let p = prepare(curve[1].key, 6, curve[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap();
        assert_eq!(p.venue, Venue::PumpCurve);
        assert_eq!(p.keys, vec![curve[0].key, curve[1].key, pyth]);
        assert_eq!(p.quote_mint, wsol_mint(), "an old-style zero quote mint means SOL");
        assert_eq!((p.token_vault, p.quote_vault), (None, None));
        let r = p.reading;
        assert_eq!(r.token_reserve, 480_693_874_781_760); // virtual
        assert_eq!(r.quote_reserve, 66_965_697_697); // virtual: 30 SOL of offset + 36.97 raised
        assert_eq!(r.real_quote_reserve, 36_965_697_697);
        assert_eq!(r.quote_usd_e18, SOL_USD_E18);
        assert_eq!(r.liquidity_usd, 2_279); // 36.97 SOL × $61.68, one side only
        assert_eq!(r.price_usd_e18, 8_592_439_132_900);
        assert_eq!(r.supply, 980_622_248_728_697);
        assert_eq!(r.market_cap_usd, 8_425);
    }

    #[test]
    fn a_bonding_curve_must_be_the_tokens_own() {
        let curve = fixture("pump_curve_live");
        let graduated = fixture("pump_curve_graduated");
        let venues = mainnet_venues();
        let (snap, pyth) = with_pyth(&curve);
        // the live curve, claimed for another token
        assert_eq!(prepare(graduated[1].key, 6, curve[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap_err(), "not this token's bonding curve");
        // no SOL/USD feed account
        assert_eq!(
            prepare(curve[1].key, 6, curve[0].key, None, &snapshot(&curve), &rules(&venues, &[])).unwrap_err(),
            "expected three accounts: bonding curve, mint, SOL/USD feed"
        );
        // no SOL/USD source configured
        let mut no_sol = rules(&venues, &[]);
        no_sol.sol_feed = None;
        assert_eq!(prepare(curve[1].key, 6, curve[0].key, Some(pyth), &snap, &no_sol).unwrap_err(), "SOL-quoted markets need a SOL/USD feed");
    }

    #[test]
    fn a_graduated_bonding_curve_is_refused() {
        // the example curve in pump.fun's docs: complete, emptied by migration, written before quote_mint existed
        let curve = fixture("pump_curve_graduated");
        assert_eq!(curve[0].data.len(), 150);
        let c = parse_pump_curve(&curve[0].data).unwrap();
        assert!(c.complete);
        assert_eq!((c.virtual_token, c.virtual_quote, c.real_quote), (0, 0, 0));
        let venues = mainnet_venues();
        let (snap, pyth) = with_pyth(&curve);
        assert_eq!(
            prepare(curve[1].key, 6, curve[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap_err(),
            "this bonding curve has graduated: bind the token's AMM pool"
        );
    }

    // ------------------------------------------------------------- PumpSwap

    #[test]
    fn pumpswap_prices_on_effective_reserves_and_counts_only_real_sol() {
        let pool = fixture("pumpswap_sol");
        let venues = mainnet_venues();
        let (snap, pyth) = with_pyth(&pool);
        let p = prepare(pool[3].key, 6, pool[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap();
        assert_eq!(p.venue, Venue::PumpSwap);
        assert_eq!(p.keys, vec![pool[0].key, pool[1].key, pool[2].key, pool[3].key, pyth]);
        assert_eq!(p.quote_mint, wsol_mint());
        let r = p.reading;
        // pump.fun's formula: effective quote = quote vault + virtual_quote_reserves
        let vault = 148_884_096_341u64;
        let virtual_quote = i128_at(&pool[0].data, 245);
        assert_eq!(virtual_quote, 17_253_380_942);
        assert_eq!(r.quote_reserve as i128, vault as i128 + virtual_quote);
        // the 0.33 SOL of fees waiting in the vault and the 17.58 SOL boost are not liquidity
        assert_eq!(r.real_quote_reserve, vault - 331_124_400);
        assert_eq!(r.token_reserve, 108_306_711_549_533);
        assert_eq!(r.liquidity_usd, 18_325);
        assert_eq!(r.price_usd_e18, 94_611_710_967_192);
        assert_eq!(r.supply, 963_622_684_354_991);
        assert_eq!(r.market_cap_usd, 91_169);
    }

    #[test]
    fn graduation_pools_sit_at_pump_funs_migration_address() {
        // both PumpSwap fixtures were created by pump.fun's migrate, one quoted in WSOL, one in another token
        for name in ["pumpswap_sol", "pumpswap_custom_quote"] {
            let pool = fixture(name);
            let quote = key_at(&pool[0].data, 75);
            assert_eq!(migration_pool(&pool[3].key, &quote, &b(PUMP), &b(PUMP_SWAP)), Some(pool[0].key), "{name}");
            // a different quote, or the PumpSwap program swapped for another, lands elsewhere
            assert_ne!(migration_pool(&pool[3].key, &b(USDC), &b(PUMP), &b(PUMP_SWAP)), Some(pool[0].key));
            assert_ne!(migration_pool(&pool[3].key, &quote, &b(PUMP), &b(AMM_V4)), Some(pool[0].key));
        }
    }

    #[test]
    fn pumpswap_reads_old_pools_and_refuses_other_quotes() {
        let pool = fixture("pumpswap_sol");
        let venues = mainnet_venues();
        // a pool written before virtual reserves and fee counters existed
        let mut old = pool.iter().map(|a| LiveAccount { key: a.key, owner: a.owner, data: a.data.clone() }).collect::<Vec<_>>();
        old[0].data.truncate(PUMP_POOL_MIN_LEN);
        let (snap, pyth) = with_pyth(&old);
        let r = prepare(pool[3].key, 6, pool[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap().reading;
        assert_eq!((r.quote_reserve, r.real_quote_reserve), (148_884_096_341, 148_884_096_341));
        assert_eq!(r.price_usd_e18, 84_786_282_547_385);
        // a boost below zero can't happen; refuse it rather than misprice
        let (mut snap, pyth) = with_pyth(&pool);
        snap[0].1[245..261].copy_from_slice(&(-331_124_401i128).to_le_bytes());
        assert_eq!(prepare(pool[3].key, 6, pool[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap_err(), "pool reports a negative boost");
        // quoted in a token that is neither SOL nor an allowlisted stablecoin
        let custom = fixture("pumpswap_custom_quote");
        assert_eq!(
            prepare(custom[3].key, 6, custom[0].key, None, &snapshot(&custom), &rules(&venues, &[(b(USDC), 6)])).unwrap_err(),
            "the pool's other side is not an allowlisted stablecoin or SOL"
        );
    }

    // -------------------------------------------------------- Raydium AMM v4

    #[test]
    fn raydium_v4_sol_usdc_agrees_with_pyth() {
        // read with WSOL as the token, the deepest SOL-USDC pool prices SOL in USDC
        let pool = fixture("raydium_v4_sol_usdc");
        let venues = mainnet_venues();
        let stables = [(b(USDC), 6)];
        let p = prepare(wsol_mint(), 9, pool[0].key, None, &snapshot(&pool), &rules(&venues, &stables)).unwrap();
        assert_eq!(p.venue, Venue::RaydiumAmmV4);
        assert_eq!(p.keys, pool.iter().map(|a| a.key).collect::<Vec<_>>());
        let r = p.reading;
        // vaults minus the PnL owed to the protocol
        assert_eq!(r.token_reserve, 78_486_217_102_991 - 37_702_289);
        assert_eq!(r.quote_reserve, 4_851_166_470_872 - 2_320_055);
        assert_eq!(r.price_usd_e18, 61_809_151_469_202_614_488); // $61.81
        assert_eq!(r.liquidity_usd, 9_702_328);
        // within 0.25% of Pyth's $61.69, read a few minutes apart
        let pyth_mid = 61_693_807_730_000_000_000u128;
        assert!(r.price_usd_e18.abs_diff(pyth_mid) * 400 < pyth_mid);
    }

    #[test]
    fn raydium_v4_with_the_token_on_the_quote_side() {
        // WSOL is the pool's coin (base) and the pump.fun coin its pc (quote)
        let pool = fixture("raydium_v4_meme_sol");
        let venues = mainnet_venues();
        let (snap, pyth) = with_pyth(&pool);
        let p = prepare(pool[3].key, 6, pool[0].key, Some(pyth), &snap, &rules(&venues, &[])).unwrap();
        assert_eq!(p.keys, vec![pool[0].key, pool[1].key, pool[2].key, pool[3].key, pyth]);
        assert_eq!(p.token_vault, Some(pool[1].key));
        let r = p.reading;
        assert_eq!((r.token_reserve, r.quote_reserve), (84_610_004_986_525, 8_304_542_451_775));
        assert_eq!(r.liquidity_usd, 1_024_420);
        assert_eq!(r.price_usd_e18, 6_053_780_127_897_681);
        assert_eq!(r.market_cap_usd, 6_053_585);
        // vault copies in the wrong order
        let mut swapped = snap.clone();
        swapped.swap(1, 2);
        assert_eq!(prepare(pool[3].key, 6, pool[0].key, Some(pyth), &swapped, &rules(&venues, &[])).unwrap_err(), "vault holds a different mint than the pool says");
    }

    #[test]
    fn raydium_v4_status_gates_swaps() {
        let pool = fixture("raydium_v4_sol_usdc");
        let venues = mainnet_venues();
        let stables = [(b(USDC), 6)];
        let read = |status: u64, open_time: u64| {
            let mut snap = snapshot(&pool);
            snap[0].1[0..8].copy_from_slice(&status.to_le_bytes());
            snap[0].1[224..232].copy_from_slice(&open_time.to_le_bytes());
            prepare(wsol_mint(), 9, pool[0].key, None, &snap, &rules(&venues, &stables)).map(|_| ())
        };
        assert_eq!(read(1, 0), Ok(()));
        assert_eq!(read(6, 0), Ok(()));
        assert_eq!(read(2, 0), Err("swaps are disabled in this pool")); // Disabled
        assert_eq!(read(3, 0), Err("swaps are disabled in this pool")); // WithdrawOnly
        assert_eq!(read(7, PUBLISHED + 31), Err("swaps are disabled in this pool")); // WaitingTrade, not open yet
        assert_eq!(read(7, PUBLISHED), Ok(()));
        assert_eq!(read(0, 0), Err("not a Raydium AMM v4 pool account"));
        let mut short = snapshot(&pool);
        short[0].1.pop();
        assert_eq!(prepare(wsol_mint(), 9, pool[0].key, None, &short, &rules(&venues, &stables)).unwrap_err(), "not a Raydium AMM v4 pool account");
    }
}
