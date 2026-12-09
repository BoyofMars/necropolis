use super::*;
use near_sdk::test_utils::{VMContextBuilder, get_logs};
use near_sdk::testing_env;

const SOL_OWNER_A: &str = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_OWNER_B: &str = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT_DEAD: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_OTHER: &str = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

fn acc(s: &str) -> AccountId {
    s.parse().unwrap()
}

fn ctx(predecessor: &str, ts_secs: u64) {
    let mut b = VMContextBuilder::new();
    b.current_account_id(acc("necropolis.testnet"))
        .predecessor_account_id(acc(predecessor))
        .block_timestamp(ts_secs * 1_000_000_000)
        .attached_deposit(NearToken::from_yoctonear(0));
    testing_env!(b.build());
}

fn contract() -> Contract {
    ctx("owner.testnet", 1_000);
    Contract::new(
        acc("owner.testnet"),
        acc("v1.signer-prod.testnet"),
        Network::Testnet,
        vec![acc("coroner.testnet")],
        Some("https://necropolis.example/api/grave".into()),
    )
}

fn appraisal(weight: u64, opens: bool) -> Appraisal {
    Appraisal {
        symbol: "RUG".into(),
        name: "Rugged".into(),
        decimals: 6,
        image: None,
        value_usd_e6: U64(weight),
        weight_usd_e6: U64(weight),
        death_score: 91,
        model_version: "dm-1.0".into(),
        plot: if opens {
            Some(PlotBaseline {
                baseline_mcap_usd: U64(40_000),
                peak_daily_volume_usd: U64(900_000),
                weight_cap_usd_e6: U64(1_000_000_000),
            })
        } else {
            None
        },
    }
}

fn pending(mint: &str, owner: &str, nonce: u32, amount: u128, weight: u64, opens: bool) -> PendingBurial {
    let path = grave_path(Chain::SolDevnet, mint, owner, nonce);
    PendingBurial {
        args: BuryArgs {
            chain: Chain::SolDevnet,
            token: mint.into(),
            origin_owner: owner.into(),
            nonce,
            deposit: DepositProof::Solana {
                tx_signature: format!("sig{}{}", nonce, owner),
                token_account: SOL_OWNER_B.into(),
                account_program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".into(),
                account_data_hex: String::new(),
                mint_data_hex: String::new(),
            },
            appraisal: appraisal(weight, opens),
            epitaph: Some("gm forever".into()),
        },
        path: path.clone(),
        deposit_key: format!("dep:{}", path),
        grave_address: Some(SOL_OWNER_B.into()),
        amount: Some(U128(amount)),
        expected_hash: Some("ab".repeat(32)),
        token_program: Some("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".into()),
    }
}

fn alive(t: u64) -> Observation {
    Observation {
        t: U64(t),
        price_usd_e18: U128(1),
        market_cap_usd: U64(2_000_000),
        liquidity_usd: U64(120_000),
        volume_24h_usd: U64(400_000),
        traders_24h: 450,
        flagged_share_bps: 500,
        sources: 2,
    }
}

#[test]
fn burial_records_tithe_weight_and_ownership() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    let id = c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000_000, 50_000_000, true));
    assert_eq!(id, 0);
    let g = c.get_grave(0).unwrap();
    assert_eq!(g.amount.0, 1_000_000);
    assert_eq!(g.tithe.0, 200_000); // 20%
    assert_eq!(g.weight_usd_e6.0, 50_000_000);
    assert_eq!(g.owner_id.as_str().len(), 64); // ed25519 implicit account
    assert_eq!(c.nft_supply_for_owner(g.owner_id.clone()).0, 1);
    let p = c.get_plot(plot_id(Chain::SolDevnet, MINT_DEAD)).unwrap();
    assert_eq!(p.grave_count, 1);
    assert_eq!(p.total_tithe.0, 200_000);
    assert_eq!(c.total_active_weight, 50_000_000);
    assert!(get_logs().iter().any(|l| l.contains("nft_mint")));
}

#[test]
fn weight_is_clamped_to_plot_cap() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    let mut first = pending(MINT_DEAD, SOL_OWNER_A, 1, 10, 900_000_000, true);
    first.args.appraisal.plot.as_mut().unwrap().weight_cap_usd_e6 = U64(1_000_000_000);
    c.inter(first);
    c.inter(pending(MINT_DEAD, SOL_OWNER_B, 2, 10, 900_000_000, false));
    assert_eq!(c.get_grave(1).unwrap().weight_usd_e6.0, 100_000_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_B, 3, 10, 900_000_000, false));
    assert_eq!(c.get_grave(2).unwrap().weight_usd_e6.0, 0);
}

#[test]
fn low_death_score_earns_no_weight() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    let mut p = pending(MINT_DEAD, SOL_OWNER_A, 1, 10, 5_000_000, true);
    p.args.appraisal.death_score = 40;
    c.inter(p);
    assert_eq!(c.get_grave(0).unwrap().weight_usd_e6.0, 0);
}

#[test]
fn rising_creates_event_and_shares_go_to_other_plots() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    // Plot X (will rise): two graves
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000_000, 10_000_000, true));
    c.inter(pending(MINT_DEAD, SOL_OWNER_B, 2, 3_000_000, 30_000_000, false));
    // Plot Y (keeps resting): two graves with weights 1:3
    c.inter(pending(MINT_OTHER, SOL_OWNER_A, 3, 5, 20_000_000, true));
    c.inter(pending(MINT_OTHER, SOL_OWNER_B, 4, 5, 60_000_000, false));
    assert_eq!(c.total_active_weight, 120_000_000);

    let pid = plot_id(Chain::SolDevnet, MINT_DEAD);
    ctx("coroner.testnet", 10_000);
    c.observe(pid.clone(), alive(10_000));
    ctx("coroner.testnet", 10_150);
    c.observe(pid.clone(), alive(10_150));
    ctx("coroner.testnet", 10_300);
    c.observe(pid.clone(), alive(10_300));
    ctx("coroner.testnet", 10_400);
    let s = c.observe(pid.clone(), alive(10_400));
    assert!(matches!(s, PlotState::Risen { .. }));

    let e = c.get_events().pop().unwrap();
    // tithe = 20% of 4,000,000 = 800,000; upkeep 10% of that
    assert_eq!(e.upkeep_amount.0, 80_000);
    assert_eq!(e.pool_amount.0, 720_000);
    // pool weight excludes the risen plot's own graves
    assert_eq!(e.pool_weight_usd_e6.0, 80_000_000);
    assert_eq!(c.total_active_weight, 80_000_000);

    // Y graves split the pool 1:3
    let y_small = c.get_share(2, e.id).unwrap();
    let y_big = c.get_share(3, e.id).unwrap();
    assert_eq!(y_small.amount.unwrap().0, 180_000);
    assert_eq!(y_big.amount.unwrap().0, 540_000);
    // X graves don't share in their own rising
    let x = c.get_share(0, e.id).unwrap();
    assert!(!x.eligible);
}

#[test]
fn graves_buried_after_a_rising_do_not_share_in_it() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true));
    c.inter(pending(MINT_OTHER, SOL_OWNER_A, 2, 1_000, 10, true));
    let pid = plot_id(Chain::SolDevnet, MINT_DEAD);
    for t in [10_000u64, 10_150, 10_300, 10_400] {
        ctx("coroner.testnet", t);
        c.observe(pid.clone(), alive(t));
    }
    ctx("necropolis.testnet", 20_000);
    c.inter(pending(MINT_OTHER, SOL_OWNER_B, 3, 1_000, 10, false));
    let late = c.get_share(2, 0).unwrap();
    assert!(!late.eligible);
    assert_eq!(late.reason.as_deref(), Some("this grave was buried after the rising"));
}

#[test]
fn late_burial_into_a_risen_plot_is_kept_but_unweighted() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true));
    let pid = plot_id(Chain::SolDevnet, MINT_DEAD);
    for t in [10_000u64, 10_150, 10_300, 10_400] {
        ctx("coroner.testnet", t);
        c.observe(pid.clone(), alive(t));
    }
    ctx("necropolis.testnet", 11_000);
    let id = c.inter(pending(MINT_DEAD, SOL_OWNER_B, 2, 1_000, 10, false));
    assert_eq!(c.get_grave(id).unwrap().weight_usd_e6.0, 0);
}

#[test]
#[should_panic(expected = "only a coroner can do this")]
fn only_coroners_observe() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true));
    ctx("random.testnet", 3_000);
    c.observe(plot_id(Chain::SolDevnet, MINT_DEAD), alive(3_000));
}

#[test]
#[should_panic(expected = "this chain is not supported on this network")]
fn mainnet_chains_rejected_on_testnet() {
    let mut c = contract();
    ctx("coroner.testnet", 2_000);
    let mut p = pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true);
    p.args.chain = Chain::Sol;
    c.bury(p.args);
}

#[test]
fn duplicate_grave_paths_are_rejected() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    let p = pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true);
    c.inter(p.clone());
    ctx("coroner.testnet", 2_100);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.bury(p.args.clone());
    }));
    assert!(r.is_err());
}

#[test]
fn bury_records_pending_and_blocks_reuse_of_deposit() {
    let mut c = contract();
    ctx("coroner.testnet", 2_000);
    let p = pending(MINT_DEAD, SOL_OWNER_A, 7, 1_000, 10, true);
    c.bury(p.args.clone());
    assert!(c.get_pending(p.path.clone()).is_some());
    // Same deposit tx under a different nonce is refused
    let mut again = p.args.clone();
    again.nonce = 8;
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        ctx("coroner.testnet", 2_001);
        c.bury(again);
    }));
    assert!(r.is_err());
}

#[test]
fn raise_requires_risen_plot_and_ossuary() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true));
    let fee = || SolanaFee { fee_payer: SOL_OWNER_B.into(), blockhash: SOL_OWNER_A.into() };
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        ctx("anyone.testnet", 2_100);
        c.raise_grave(0, Some(fee()), None, None, None);
    }));
    assert!(r.is_err(), "cannot raise a resting plot");

    let pid = plot_id(Chain::SolDevnet, MINT_DEAD);
    for t in [10_000u64, 10_150, 10_300, 10_400] {
        ctx("coroner.testnet", t);
        c.observe(pid.clone(), alive(t));
    }
    c.ossuaries.insert(Chain::SolDevnet, "11111111111111111111111111111112".into());
    ctx("anyone.testnet", 11_000);
    c.raise_grave(0, Some(fee()), None, None, None);
    let p = c.get_payout("raise:0".into()).unwrap();
    assert_eq!(p.amounts[0].0, 800);
    assert_eq!(p.amounts[1].0, 200);
    assert_eq!(p.recipient, SOL_OWNER_A); // implicit owner → own key
    assert_eq!(p.unsigned.len(), 1);
}

#[test]
fn owner_actions_need_a_signature_from_implicit_owners() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true));
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.set_epitaph(0, "hello".into(), None);
    }));
    assert!(r.is_err());
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.set_epitaph(0, "hello".into(), Some(OwnerAuth { nonce: 0, signature: "11".repeat(64) }));
    }));
    assert!(r.is_err());
}

#[test]
fn derived_key_parsing() {
    let sol = address_from_derived_key(Chain::SolDevnet, "ed25519:6vSEtQxrQj6txUMh33WC4ERyCWmNMRTdufDWAaDY3Un2").unwrap();
    assert_eq!(sol, "6vSEtQxrQj6txUMh33WC4ERyCWmNMRTdufDWAaDY3Un2");
    assert!(address_from_derived_key(Chain::BaseSepolia, "ed25519:abc").is_err());
}

// ------------------------------------------------------------ MPC-read markets

const NGMI: &str = "bA2zfsHzXQU2QXNg38oBXcybBqHJBmR9KB9FXVoRJVy";
const NGMI_POOL: &str = "9qdP4ijxxWV36CEwzSEP11T7kop2hvYaRQsTezo9PPZn";
const TUSDC: &str = "3gkxUqqFfRtaB1U6Zo5gorDz8Nji9LwpM8GSKvdeErnC";
const DEVNET_CPMM: &str = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";

/// The NGMI plot, after its pool opened for trading.
fn market_plot() -> (Contract, String) {
    let mut c = contract();
    ctx("necropolis.testnet", NG);
    c.inter(pending(NGMI, SOL_OWNER_A, 1, 1_000_000, 50_000_000, true));
    ctx("owner.testnet", NG + 10);
    c.set_market_config(MarketConfig {
        venues: vec![VenueProgram { venue: Venue::RaydiumCpmm, program: DEVNET_CPMM.into() }],
        stable_mints: vec![StableMint { mint: TUSDC.into(), decimals: 6 }],
        sol_usd: None,
    });
    (c, plot_id(Chain::SolDevnet, NGMI))
}

/// The live NGMI pool accounts, as the coroner would submit them.
fn live_accounts() -> (String, Vec<AccountSnapshot>) {
    let m = market::tests::live_market();
    let accounts = m
        .accounts
        .iter()
        .map(|a| AccountSnapshot { owner: solana::to_b58(&a.owner), data: near_sdk::json_types::Base64VecU8(a.data.clone()) })
        .collect();
    (bs58::encode(m.anchor).into_string(), accounts)
}

/// What a quorum of one agreed on, as `observe_market` passes it to its callback.
fn agreement() -> Agreement {
    Agreement { counted: vec![], majority: true }
}

fn bind(c: &mut Contract, pid: &str) {
    ctx("coroner.testnet", NG + 20);
    let (anchor, accounts) = live_accounts();
    let (_, o, binding, reading) = c.prepare_market(pid, alive(NG + 20), NGMI_POOL.into(), anchor, accounts, None);
    ctx("necropolis.testnet", NG + 30);
    verified(c, pid, o, binding, reading).unwrap();
}

#[test]
fn mpc_read_market_replaces_reported_numbers_and_binds_the_pool() {
    let (mut c, pid) = market_plot();
    ctx("coroner.testnet", NG + 20);
    let (anchor, accounts) = live_accounts();
    // The coroner claims a thriving market (alive(): $120k liquidity, $2M mcap). The pool says otherwise.
    let (args, o, binding, reading) = c.prepare_market(&pid, alive(NG + 20), NGMI_POOL.into(), anchor, accounts, None);
    // Same request the MPC network answered live on 2026-11-10.
    assert_eq!(reading.proof_hash, "92235a8baa0949c0cc475add6560370f59b2dcc672ddf74505386416023f68cd");
    assert!(args.contains(&reading.proof_hash));
    assert_eq!(o.liquidity_usd.0, 600);
    assert_eq!(o.market_cap_usd.0, 349);
    assert_eq!(o.volume_24h_usd.0, 400_000, "volume still comes from the coroner");
    assert_eq!(binding.quote_mint, TUSDC);
    assert_eq!(binding.program, DEVNET_CPMM);

    ctx("necropolis.testnet", NG + 30);
    // A different answer, or no answer, from the MPC network changes nothing.
    let wrong = Ok(json!({ "payload_hash": "00".repeat(32) }));
    assert!(c.on_market_verified(pid.clone(), o.clone(), binding.clone(), reading.clone(), agreement(), wrong).is_none());
    assert!(c.on_market_verified(pid.clone(), o.clone(), binding.clone(), reading.clone(), agreement(), Err(PromiseError::Failed)).is_none());
    assert!(c.get_pool_binding(pid.clone()).is_none());
    assert_eq!(c.get_plot(pid.clone()).unwrap().observations, 0);

    // The matching answer binds the pool, stores the reading and runs the rite on verified numbers.
    let state = verified(&mut c, &pid, o, binding, reading).unwrap();
    assert!(matches!(state, PlotState::Resting { .. }), "$600 of liquidity cannot stir a plot");
    assert_eq!(c.get_pool_binding(pid.clone()).unwrap().pool, NGMI_POOL);
    let r = c.get_market_reading(pid.clone()).unwrap();
    assert_eq!((r.liquidity_usd.0, r.market_cap_usd.0), (600, 349));
    assert_eq!(c.get_plot(pid).unwrap().observations, 1);
    assert!(get_logs().iter().any(|l| l.contains("pool_bound")));
}

#[test]
#[should_panic(expected = "use observe_market")]
fn bound_plots_refuse_reported_markets() {
    let (mut c, pid) = market_plot();
    bind(&mut c, &pid);
    ctx("coroner.testnet", NG + 100);
    c.observe(pid, alive(NG + 100));
}

#[test]
#[should_panic(expected = "bound to a different pool")]
fn bound_plots_refuse_other_pools() {
    let (mut c, pid) = market_plot();
    bind(&mut c, &pid);
    ctx("coroner.testnet", NG + 100);
    let (anchor, accounts) = live_accounts();
    c.prepare_market(&pid, alive(NG + 100), SOL_OWNER_B.into(), anchor, accounts, None);
}

#[test]
#[should_panic(expected = "not an allowlisted stablecoin")]
fn markets_need_an_allowlisted_stablecoin() {
    let mut c = contract();
    ctx("necropolis.testnet", NG);
    c.inter(pending(NGMI, SOL_OWNER_A, 1, 1_000_000, 50_000_000, true));
    // testnet default config has no stablecoin
    ctx("coroner.testnet", NG + 20);
    let (anchor, accounts) = live_accounts();
    c.prepare_market(&plot_id(Chain::SolDevnet, NGMI), alive(NG + 20), NGMI_POOL.into(), anchor, accounts, None);
}

// ------------------------- v2 venues, read from Solana mainnet snapshots

const PUMP: &str = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const WSOL: &str = "So11111111111111111111111111111111111111112";
/// publish time of the Pyth SOL/USD snapshot
const PYTH_AT: u64 = 1_796_586_553;

fn b58(k: &[u8; 32]) -> String {
    solana::to_b58(k)
}

fn snapshots(accounts: &[market::tests::LiveAccount]) -> Vec<AccountSnapshot> {
    accounts
        .iter()
        .map(|a| AccountSnapshot { owner: b58(&a.owner), data: near_sdk::json_types::Base64VecU8(a.data.clone()) })
        .collect()
}

/// The market's snapshots with the Pyth SOL/USD account appended, and that account's key.
fn with_pyth(market_accounts: &[market::tests::LiveAccount]) -> (Vec<AccountSnapshot>, String) {
    let pyth = market::tests::fixture("pyth_sol_usd");
    let mut accounts = snapshots(market_accounts);
    accounts.extend(snapshots(&pyth));
    (accounts, b58(&pyth[0].key))
}

fn anchor() -> String {
    bs58::encode(market::tests::live_market().anchor).into_string()
}

/// A plot for `mint` on a contract that uses mainnet's default markets, opened just before the Pyth snapshot.
fn mainnet_market_plot(mint: &str) -> (Contract, String) {
    let mut c = contract();
    ctx("necropolis.testnet", PYTH_AT - 100);
    c.inter(pending(mint, SOL_OWNER_A, 1, 1_000_000, 50_000_000, true));
    ctx("owner.testnet", PYTH_AT - 90);
    c.set_market_config(default_market_config(Network::Mainnet));
    (c, plot_id(Chain::SolDevnet, mint))
}

/// The MPC network's answer when it read exactly what the contract expected.
fn verified(c: &mut Contract, pid: &str, o: Observation, binding: PoolBinding, reading: MarketReading) -> Option<PlotState> {
    let ok = Ok(json!({ "payload_hash": reading.proof_hash }));
    c.on_market_verified(pid.to_string(), o, binding, reading, agreement(), ok)
}

/// Bind a plot to its coin's pump.fun bonding curve, as an earlier reading would have.
fn bind_to_curve(pid: &str, mint: &[u8; 32]) -> String {
    let (curve, _) = solana::find_program_address(&[b"bonding-curve".as_slice(), mint.as_slice()], &solana::b58(PUMP).unwrap()).unwrap();
    let binding = PoolBinding {
        pool: b58(&curve),
        venue: Venue::PumpCurve,
        program: PUMP.into(),
        token_vault: None,
        quote_vault: None,
        quote_mint: WSOL.into(),
        bound_at: U64(PYTH_AT - 50),
        migrated_from: None,
    };
    raw_set(&binding_key(pid), &binding);
    b58(&curve)
}

#[test]
fn a_sol_quoted_pumpswap_pool_is_priced_with_pyth_and_binds() {
    let pool = market::tests::fixture("pumpswap_sol");
    let (mut c, pid) = mainnet_market_plot(&b58(&pool[3].key));
    ctx("coroner.testnet", PYTH_AT + 30);
    let (accounts, pyth) = with_pyth(&pool);
    let (args, o, binding, reading) = c.prepare_market(&pid, alive(PYTH_AT + 30), b58(&pool[0].key), anchor(), accounts, Some(pyth.clone()));
    // the MPC network is asked for the pool's four accounts, then the Pyth account, in that order
    let mut at = 0;
    for key in pool.iter().map(|a| a.key).chain([solana::b58(&pyth).unwrap()]) {
        let k = hex::encode(key);
        at += args[at..].find(&k).expect("every key is in the request, in order") + k.len();
    }
    assert_eq!(binding.venue, Venue::PumpSwap);
    assert_eq!(binding.quote_mint, WSOL);
    assert_eq!(binding.token_vault, Some(b58(&pool[1].key)));
    assert_eq!(reading.price_feed, Some(pyth));
    assert_eq!(reading.quote_usd_e18.0, 61_678_336_860_000_000_000); // SOL at Pyth's low edge, $61.68
    assert_eq!((o.liquidity_usd.0, o.market_cap_usd.0), (18_325, 91_169));
    assert_eq!(o.volume_24h_usd.0, 400_000, "volume still comes from the coroner");

    ctx("necropolis.testnet", PYTH_AT + 40);
    let state = verified(&mut c, &pid, o, binding, reading).unwrap();
    assert!(matches!(state, PlotState::Resting { .. }), "$18k of real liquidity is below the rite's floor");
    assert_eq!(c.get_pool_binding(pid.clone()).unwrap().venue, Venue::PumpSwap);
    assert_eq!(c.get_market_reading(pid).unwrap().real_quote_reserve.0, 148_552_971_941);
}

#[test]
fn a_live_bonding_curve_binds_through_the_mpc_round_trip() {
    let curve = market::tests::fixture("pump_curve_live");
    let (mut c, pid) = mainnet_market_plot(&b58(&curve[1].key));
    ctx("coroner.testnet", PYTH_AT + 30);
    let (accounts, pyth) = with_pyth(&curve);
    let (_, o, binding, reading) = c.prepare_market(&pid, alive(PYTH_AT + 30), b58(&curve[0].key), anchor(), accounts, Some(pyth));
    assert_eq!(binding.venue, Venue::PumpCurve);
    assert_eq!((binding.token_vault.clone(), binding.quote_vault.clone()), (None, None));
    assert_eq!((o.liquidity_usd.0, o.market_cap_usd.0), (2_279, 8_425));
    ctx("necropolis.testnet", PYTH_AT + 40);
    verified(&mut c, &pid, o, binding, reading).unwrap();
    assert_eq!(c.get_pool_binding(pid).unwrap().venue, Venue::PumpCurve);
}

#[test]
#[should_panic(expected = "SOL/USD feed")]
fn a_sol_quoted_market_needs_the_pyth_account() {
    let pool = market::tests::fixture("pumpswap_sol");
    let (c, pid) = mainnet_market_plot(&b58(&pool[3].key));
    ctx("coroner.testnet", PYTH_AT + 30);
    c.prepare_market(&pid, alive(PYTH_AT + 30), b58(&pool[0].key), anchor(), snapshots(&pool), None);
}

#[test]
#[should_panic(expected = "stale")]
fn a_stale_sol_price_is_refused() {
    let pool = market::tests::fixture("pumpswap_sol");
    let (c, pid) = mainnet_market_plot(&b58(&pool[3].key));
    ctx("coroner.testnet", PYTH_AT + 601); // the default allows 600 s
    let (accounts, pyth) = with_pyth(&pool);
    c.prepare_market(&pid, alive(PYTH_AT + 601), b58(&pool[0].key), anchor(), accounts, Some(pyth));
}

#[test]
fn a_graduated_coin_moves_from_its_curve_to_its_pumpswap_pool() {
    let pool = market::tests::fixture("pumpswap_sol");
    let (mut c, pid) = mainnet_market_plot(&b58(&pool[3].key));
    let curve = bind_to_curve(&pid, &pool[3].key);

    ctx("coroner.testnet", PYTH_AT + 30);
    let (accounts, pyth) = with_pyth(&pool);
    let (_, o, binding, reading) =
        c.prepare_market(&pid, alive(PYTH_AT + 30), b58(&pool[0].key), anchor(), accounts.clone(), Some(pyth.clone()));
    assert_eq!(binding.migrated_from, Some(curve.clone()));
    ctx("necropolis.testnet", PYTH_AT + 40);
    verified(&mut c, &pid, o, binding, reading).unwrap();
    let b = c.get_pool_binding(pid.clone()).unwrap();
    assert_eq!((b.pool, b.venue), (b58(&pool[0].key), Venue::PumpSwap));
    assert!(get_logs().iter().any(|l| l.contains("pool_migrated")));

    // there is no way back to the curve
    ctx("coroner.testnet", PYTH_AT + 50);
    let back = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.prepare_market(&pid, alive(PYTH_AT + 50), curve.clone(), anchor(), accounts.clone(), Some(pyth.clone()))
    }));
    assert!(back.is_err());
}

#[test]
#[should_panic(expected = "bound to a different pool")]
fn only_its_own_graduation_pool_replaces_a_bonding_curve() {
    let pool = market::tests::fixture("pumpswap_sol");
    let (c, pid) = mainnet_market_plot(&b58(&pool[3].key));
    bind_to_curve(&pid, &pool[3].key);
    ctx("coroner.testnet", PYTH_AT + 30);
    let (accounts, pyth) = with_pyth(&pool);
    // the same pool data, presented under a key that isn't pump.fun's migration address for this coin
    c.prepare_market(&pid, alive(PYTH_AT + 30), SOL_OWNER_B.into(), anchor(), accounts, Some(pyth));
}

#[test]
fn both_networks_default_to_every_venue_and_the_pyth_feed() {
    for network in [Network::Testnet, Network::Mainnet] {
        let cfg = default_market_config(network);
        let venues: Vec<Venue> = cfg.venues.iter().map(|v| v.venue).collect();
        assert_eq!(venues, vec![Venue::RaydiumCpmm, Venue::RaydiumAmmV4, Venue::PumpSwap, Venue::PumpCurve]);
        let feed = sol_feed(cfg.sol_usd.as_ref().unwrap());
        assert_eq!(hex::encode(feed.feed_id), "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");
        assert_eq!(feed.max_age_secs, 600);
    }
    let c = contract();
    assert_eq!(c.get_market_config(), default_market_config(Network::Testnet));
}

#[test]
#[should_panic(expected = "feed_id must be 32 bytes")]
fn a_malformed_sol_feed_is_refused() {
    let mut c = contract();
    let mut cfg = default_market_config(Network::Testnet);
    cfg.sol_usd.as_mut().unwrap().feed_id = "ef0d".into();
    c.set_market_config(cfg);
}

#[test]
#[should_panic(expected = "max_age_secs")]
fn the_sol_price_age_is_capped_at_an_hour() {
    let mut c = contract();
    let mut cfg = default_market_config(Network::Testnet);
    cfg.sol_usd.as_mut().unwrap().max_age_secs = 3_601;
    c.set_market_config(cfg);
}

// ----------------------------------------------------------------- candles

/// ed25519 seed [7; 32], signing light_candle for grave 0 (generated with @noble/curves).
const CANDLE_MOURNER: &str = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
const CANDLE_SIG: &str = "2rJs4vt5TsrW25BFEQxXp6MXRwtnuYYYXKDPNievExTdxYaLHsxtZo5CmFQ6H17RKzoDCFcCGaAHoYpu2YALLRRj";

fn grave_for_candles() -> Contract {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 5_000_000, true));
    c.inter(pending(MINT_OTHER, SOL_OWNER_B, 2, 1_000, 5_000_000, true));
    c
}

#[test]
fn wallet_mourners_light_one_candle_per_grave_through_a_relayer() {
    let mut c = grave_for_candles();
    ctx("sexton.testnet", 2_100); // the relayer pays; the signature is the mourner's
    let n = c.light_candle(0, acc(CANDLE_MOURNER), Some(CANDLE_SIG.into()));
    assert_eq!(n.0, 1);
    assert!(c.has_lit_candle(0, acc(CANDLE_MOURNER)));
    ctx("alice.testnet", 2_200);
    c.light_candle(0, acc("alice.testnet"), None);
    c.light_candle(1, acc("alice.testnet"), None);
    assert_eq!(c.get_candles(vec![0, 1, 9]).iter().map(|x| x.0).collect::<Vec<_>>(), vec![2, 1, 0]);
    assert_eq!(c.get_most_mourned(Some(5)).iter().map(|(id, n)| (*id, n.0)).collect::<Vec<_>>(), vec![(0, 2), (1, 1)]);
    assert_eq!(c.get_candle_total().0, 3);
    assert!(get_logs().iter().any(|l| l.contains("\"candle\"")));
}

#[test]
#[should_panic(expected = "already lit a candle here")]
fn a_mourner_cannot_light_twice() {
    let mut c = grave_for_candles();
    ctx("sexton.testnet", 2_100);
    c.light_candle(0, acc(CANDLE_MOURNER), Some(CANDLE_SIG.into()));
    c.light_candle(0, acc(CANDLE_MOURNER), Some(CANDLE_SIG.into()));
}

#[test]
#[should_panic(expected = "invalid mourner signature")]
fn a_candle_signature_is_bound_to_its_grave() {
    let mut c = grave_for_candles();
    ctx("sexton.testnet", 2_100);
    // the grave-0 signature replayed on grave 1
    c.light_candle(1, acc(CANDLE_MOURNER), Some(CANDLE_SIG.into()));
}

#[test]
#[should_panic(expected = "named mourners light their own candles")]
fn nobody_lights_a_candle_for_a_named_account() {
    let mut c = grave_for_candles();
    ctx("sexton.testnet", 2_100);
    c.light_candle(0, acc("alice.testnet"), None);
}

// ----------------------------------------------------------------- $BONES

/// Solana address of the ed25519 seed [7; 32] (implicit account CANDLE_MOURNER).
const SEED7_ORIGIN: &str = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";
/// Its signature over exhume_bones { grave: 0, amount: 10000000, nonce: 0 }.
const SEED7_EXHUME_SIG: &str = "3vrQs8xvBZuSN4ivbxtYoZ58uRqAQwKym9RXyoXVGinXRgtUGbFUnkMtCzsNa1G3AVTn5CXbzQ76PrJvqKMTSrf8";
/// Its signature over transfer_bones { receiver: alice.testnet, amount: 4000000, nonce: 1 }.
const SEED7_TRANSFER_SIG: &str = "16aiSasY6vUscL1YQifkLz3qJnnT57vfHs64Ag1BHSGJnWm1NFVneTES4JNwcAT1QH81sBA9tySCH7pk5gNf94Q";

fn implicit(origin: &str) -> AccountId {
    auth::implicit_owner(origin, true).unwrap()
}

/// The NEAR account grave `id` controls.
fn gacct(id: u64) -> AccountId {
    accounts::grave_account(&acc("necropolis.testnet"), id)
}

fn ctx_yocto(predecessor: &str, ts_secs: u64) {
    let mut b = VMContextBuilder::new();
    b.current_account_id(acc("necropolis.testnet"))
        .predecessor_account_id(acc(predecessor))
        .block_timestamp(ts_secs * 1_000_000_000)
        .attached_deposit(NearToken::from_yoctonear(1));
    testing_env!(b.build());
}

fn rise(c: &mut Contract, mint: &str, start: u64) {
    let pid = plot_id(Chain::SolDevnet, mint);
    for t in [start, start + 150, start + 300, start + 400] {
        ctx("coroner.testnet", t);
        c.observe(pid.clone(), alive(t));
    }
}

/// $BONES live from an empty cemetery: A buries in plot X (10 BONES), B in plot Y (30 BONES).
fn bones_cemetery() -> (Contract, AccountId, AccountId) {
    let mut c = contract();
    ctx("owner.testnet", 1_500);
    c.bones_genesis();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000_000, 10_000_000, true));
    c.inter(pending(MINT_OTHER, SOL_OWNER_B, 2, 1_000, 30_000_000, true));
    (c, implicit(SOL_OWNER_A), implicit(SOL_OWNER_B))
}

#[test]
fn genesis_mints_bones_for_resting_weighted_graves_only() {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000_000, 10_000_000, true));
    c.inter(pending(MINT_OTHER, SOL_OWNER_B, 2, 1_000, 30_000_000, true));
    rise(&mut c, MINT_DEAD, 10_000); // a rising before $BONES
    assert_eq!(c.ft_total_supply().0, 0);
    ctx("owner.testnet", 11_000);
    assert_eq!(c.bones_genesis().0, 30_000_000, "only the grave still resting");
    assert_eq!(c.ft_balance_of(gacct(1)).0, 30_000_000, "minted into the grave's own account");
    assert_eq!(c.ft_balance_of(implicit(SOL_OWNER_B)).0, 0);
    assert_eq!(c.get_bones_genesis(), Some(1));
    assert!(c.get_share(1, 0).unwrap().eligible, "the earlier rising still pays per grave");
    assert_eq!(c.ft_metadata().symbol, "BONES");
    assert_eq!(c.ft_metadata().decimals, 6);
    assert!(get_logs().iter().any(|l| l.contains("\"nep141\"") && l.contains("ft_mint")));
}

#[test]
fn bones_grow_with_deaths_shrink_with_risings_and_pay_holders_at_the_rising() {
    let (mut c, a, _b) = bones_cemetery();
    assert_eq!(c.ft_total_supply().0, 40_000_000);
    assert_eq!((c.ft_balance_of(gacct(0)).0, c.ft_balance_of(gacct(1)).0), (10_000_000, 30_000_000));
    // 10 BONES leave grave 1's account for alice before X rises (as if exhumed and sold)
    ctx("necropolis.testnet", 3_000);
    c.bones_transfer_internal(&gacct(1), &acc("alice.testnet"), 10_000_000, Some("exhumed and sold"));
    rise(&mut c, MINT_DEAD, 10_000);
    // X rose: the BONES inside its grave are burned
    assert_eq!(c.ft_balance_of(gacct(0)).0, 0);
    assert_eq!(c.get_grave_bones(0).unwrap().burned.0, 10_000_000);
    assert_eq!(c.ft_total_supply().0, 30_000_000);
    let e = c.get_events().pop().unwrap();
    assert_eq!(e.pool_weight_usd_e6.0, 30_000_000);
    assert_eq!(e.pool_amount.0, 180_000); // 20% of 1,000,000 less 10% upkeep
    // alice sells after the rising: her claim on it stays hers
    ctx_yocto("alice.testnet", 12_000);
    c.ft_transfer(acc("bob.testnet"), U128(10_000_000), None);
    assert_eq!(c.get_bones_share(e.id, gacct(1)).unwrap().amount.unwrap().0, 120_000);
    assert_eq!(c.get_bones_share(e.id, acc("alice.testnet")).unwrap().amount.unwrap().0, 60_000);
    assert!(!c.get_bones_share(e.id, acc("bob.testnet")).unwrap().eligible);
    assert!(!c.get_bones_share(e.id, a).unwrap().eligible);
    assert!(!c.get_share(1, e.id).unwrap().eligible, "per-grave claims are closed for BONES-era risings");
    // burying after the rising mints BONES but can't skim this pool
    ctx("necropolis.testnet", 13_000);
    c.inter(pending(MINT_OTHER, SOL_OWNER_A, 3, 1_000, 5_000_000, false));
    assert_eq!(c.ft_balance_of(gacct(2)).0, 5_000_000);
    assert_eq!(c.get_bones_share(e.id, gacct(2)).unwrap().reason.as_deref(), Some("held no BONES at the rising"));
}

#[test]
fn claim_bones_pays_the_holders_own_key_once() {
    let (mut c, _a, _b) = bones_cemetery();
    rise(&mut c, MINT_DEAD, 10_000);
    c.ossuaries.insert(Chain::SolDevnet, "11111111111111111111111111111112".into());
    let fee = || SolanaFee { fee_payer: SOL_OWNER_A.into(), blockhash: SOL_OWNER_A.into() };
    let holder = gacct(1); // grave 1's account holds its BONES
    ctx("anyone.testnet", 11_000);
    let early = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = c.claim_bones(0, holder.clone(), None, None, Some(fee()), None);
    }));
    assert!(early.is_err(), "no claim before the risen graves are raised: the tithe isn't in the ossuary yet");
    assert!(!c.get_bones_share(0, holder.clone()).unwrap().claimed);
    c.graves.get_mut(0).unwrap().raised = true; // raise_grave's MPC callback sets this
    let _ = c.claim_bones(0, holder.clone(), None, None, Some(fee()), None);
    let p = c.get_payout(format!("bones:0:{}", holder)).unwrap();
    assert_eq!(p.recipient, SOL_OWNER_B, "paid to the grave holder's own Solana key");
    assert_eq!(p.amounts[0].0, 180_000, "the only holder takes the whole pool");
    assert!(c.get_bones_share(0, holder.clone()).unwrap().claimed);
    assert!(c.get_grave_history(1).iter().any(|h| h.kind == "earned" && h.amount == Some(U128(180_000))));
    let again = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = c.claim_bones(0, holder.clone(), None, None, Some(fee()), None);
    }));
    assert!(again.is_err(), "a share is claimed once");
}

/// The NFT brief's hard case: the grave is sold between a rising and its payout.
/// The unclaimed share belongs to the grave's account, so it follows the NFT;
/// the seller can no longer move its BONES or redirect its payouts.
#[test]
fn a_sale_in_the_middle_of_a_payout_pays_the_buyer() {
    let (mut c, _a, b) = bones_cemetery();
    rise(&mut c, MINT_DEAD, 10_000); // grave 1's account held 30 BONES at this rising
    c.graves.get_mut(0).unwrap().raised = true;
    c.ossuaries.insert(Chain::SolDevnet, "11111111111111111111111111111112".into());
    // grave 1 changes hands before anyone claims
    ctx("necropolis.testnet", 11_000);
    c.internal_transfer(1, &b, &acc("buyer.testnet"), Some("sold".into()));
    ctx("buyer.testnet", 11_100);
    c.set_payout_address(1, SOL_OWNER_A.into(), None); // the buyer's Solana wallet
    // anyone can trigger the claim; it pays the grave's holder now
    ctx("anyone.testnet", 11_200);
    let fee = SolanaFee { fee_payer: SOL_OWNER_A.into(), blockhash: SOL_OWNER_A.into() };
    let _ = c.claim_bones(0, gacct(1), None, None, Some(fee), None);
    assert_eq!(c.get_payout(format!("bones:0:{}", gacct(1))).unwrap().recipient, SOL_OWNER_A, "the buyer is paid, not the seller");
    // the seller can't exhume the BONES left inside: only the holder can act for the account
    ctx(b.as_str(), 11_300);
    let seller = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.exhume_bones(1, U128(1), None);
    }));
    assert!(seller.is_err(), "the old owner has no say over the grave's account");
    // the buyer can
    ctx("buyer.testnet", 11_400);
    c.exhume_bones(1, U128(5_000_000), None);
    assert_eq!(c.ft_balance_of(acc("buyer.testnet")).0, 5_000_000);
    assert_eq!(c.ft_balance_of(gacct(1)).0, 25_000_000);
    // the history shows who held it, what it earned and what left it
    let kinds: Vec<String> = c.get_grave_history(1).into_iter().map(|h| h.kind).collect();
    assert_eq!(kinds, ["buried", "bones_minted", "transferred", "earned", "bones_exhumed"]);
}

/// A claim made before the sale was already paid to the seller's key; the
/// buyer can't claim it a second time.
#[test]
fn a_claim_made_before_the_sale_stays_with_the_seller() {
    let (mut c, _a, b) = bones_cemetery();
    rise(&mut c, MINT_DEAD, 10_000);
    c.graves.get_mut(0).unwrap().raised = true;
    c.ossuaries.insert(Chain::SolDevnet, "11111111111111111111111111111112".into());
    let fee = || SolanaFee { fee_payer: SOL_OWNER_A.into(), blockhash: SOL_OWNER_A.into() };
    ctx("anyone.testnet", 11_000);
    let _ = c.claim_bones(0, gacct(1), None, None, Some(fee()), None);
    ctx("necropolis.testnet", 11_100);
    c.internal_transfer(1, &b, &acc("buyer.testnet"), None);
    ctx("anyone.testnet", 11_200);
    let twice = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = c.claim_bones(0, gacct(1), None, None, Some(fee()), None);
    }));
    assert!(twice.is_err());
    assert_eq!(c.get_payout(format!("bones:0:{}", gacct(1))).unwrap().recipient, SOL_OWNER_B);
}

#[test]
fn grave_accounts_are_recognised_and_nothing_else_is() {
    let me = acc("necropolis.testnet");
    assert_eq!(accounts::grave_id_of(&acc("g42.necropolis.testnet"), &me), Some(42));
    assert_eq!(accounts::grave_id_of(&acc("g0.necropolis.testnet"), &me), Some(0));
    for not in ["g042.necropolis.testnet", "gx.necropolis.testnet", "g1.evil.necropolis.testnet", "g1.necropolis.testnet.evil", "alice.testnet", "g.necropolis.testnet"] {
        assert_eq!(accounts::grave_id_of(&acc(not), &me), None, "{}", not);
    }
}

#[test]
fn bones_rules_are_readable_and_every_mint_and_burn_is_logged() {
    let (mut c, _a, _b) = bones_cemetery();
    let r = c.get_bones_rules();
    assert_eq!((r.tithe_bps, r.upkeep_bps, r.min_death_score, r.decimals), (2_000, 1_000, 60, 6));
    assert!(r.setters.is_empty(), "no method can change the mechanic");
    rise(&mut c, MINT_DEAD, 10_000);
    let log: Vec<(String, u64, u128, u128, AccountId)> = c
        .get_bones_log(None, None)
        .into_iter()
        .map(|e| (e.kind, e.grave_id.0, e.amount.0, e.supply_after.0, e.account))
        .collect();
    assert_eq!(
        log,
        [
            ("mint".to_string(), 0, 10_000_000, 10_000_000, gacct(0)),
            ("mint".to_string(), 1, 30_000_000, 40_000_000, gacct(1)),
            // one burn for the whole risen plot, from its first grave on
            ("burn".to_string(), 0, 10_000_000, 30_000_000, acc("necropolis.testnet")),
        ]
    );
    assert_eq!(c.get_bones_rules().mints_and_burns.0, 3);
    assert_eq!(c.get_bones_log(Some(U64(2)), Some(5)).len(), 1);
}

#[test]
fn wallet_holders_move_bones_with_a_signature() {
    let mut c = contract();
    ctx("owner.testnet", 1_500);
    c.bones_genesis();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SEED7_ORIGIN, 1, 1_000, 10_000_000, true));
    let holder = acc(CANDLE_MOURNER);
    assert_eq!(c.ft_balance_of(gacct(0)).0, 10_000_000, "BONES start inside the grave");
    ctx("sexton.testnet", 3_000); // the relayer pays; the signatures are the holder's
    c.exhume_bones(0, U128(10_000_000), Some(OwnerAuth { nonce: 0, signature: SEED7_EXHUME_SIG.into() }));
    assert_eq!(c.ft_balance_of(holder.clone()).0, 10_000_000);
    c.bones_transfer(holder.clone(), acc("alice.testnet"), U128(4_000_000), Some(OwnerAuth { nonce: 1, signature: SEED7_TRANSFER_SIG.into() }));
    assert_eq!(c.ft_balance_of(acc("alice.testnet")).0, 4_000_000);
    assert_eq!(c.ft_balance_of(holder.clone()).0, 6_000_000);
    let replay = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        c.bones_transfer(holder.clone(), acc("alice.testnet"), U128(4_000_000), Some(OwnerAuth { nonce: 1, signature: SEED7_TRANSFER_SIG.into() }));
    }));
    assert!(replay.is_err(), "a signature moves BONES once");
}

#[test]
#[should_panic(expected = "Requires attached deposit of exactly 1 yoctoNEAR")]
fn ft_transfer_needs_one_yocto() {
    let (mut c, _a, _b) = bones_cemetery();
    ctx("necropolis.testnet", 2_500);
    c.bones_transfer_internal(&gacct(1), &acc("alice.testnet"), 5, None);
    ctx("alice.testnet", 3_000);
    c.ft_transfer(acc("bob.testnet"), U128(1), None);
}

#[test]
#[should_panic(expected = "not enough BONES")]
fn nobody_spends_bones_they_do_not_have() {
    let (mut c, _a, _b) = bones_cemetery();
    ctx_yocto("alice.testnet", 3_000);
    c.ft_transfer(acc("bob.testnet"), U128(1), None);
}

// ------------------------------------------------------------- coroner quorum

const CORONERS: [&str; 3] = ["coroner.testnet", "coroner-b.testnet", "coroner-c.testnet"];

/// A plot watched by three coroners, `min_coroners` of whom must agree
/// within 600 s. `set_quorum` refuses two, three of three and a 600 s window
/// on testnet terms; these tests exercise the mechanics on their own.
fn quorum_plot(min_coroners: u8) -> (Contract, String) {
    let mut c = contract();
    ctx("necropolis.testnet", 2_000);
    c.inter(pending(MINT_DEAD, SOL_OWNER_A, 1, 1_000, 10, true));
    ctx("owner.testnet", 2_010);
    c.add_coroner(acc(CORONERS[1]));
    c.add_coroner(acc(CORONERS[2]));
    force_quorum(min_coroners, 600);
    (c, plot_id(Chain::SolDevnet, MINT_DEAD))
}

/// What an honest coroner sees for a coin that is still dead.
fn dead(t: u64) -> Observation {
    Observation {
        liquidity_usd: U64(8_000),
        volume_24h_usd: U64(9_000),
        market_cap_usd: U64(60_000),
        traders_24h: 30,
        flagged_share_bps: 2_000,
        ..alive(t)
    }
}

fn observe_as(c: &mut Contract, coroner: &str, pid: &str, o: Observation) -> PlotState {
    ctx(coroner, o.t.0);
    c.observe(pid.to_string(), o)
}

const UNTOUCHED: PlotState = PlotState::Resting { false_dawns: 0, last_observed_at: None };

#[test]
fn one_coroner_cannot_move_a_plot_that_needs_two() {
    let (mut c, pid) = quorum_plot(2);
    assert_eq!(c.get_quorum(), Quorum { min_coroners: 2, max_report_age_secs: 600 });
    let s = observe_as(&mut c, CORONERS[0], &pid, alive(10_000));
    assert_eq!(s, UNTOUCHED);
    assert_eq!(c.get_plot(pid.clone()).unwrap().observations, 0);
    assert!(get_logs().iter().any(|l| l.contains("awaiting_quorum")));
    assert_eq!(c.get_vitals_reports(pid.clone()).len(), 1);

    let s = observe_as(&mut c, CORONERS[1], &pid, alive(10_030));
    // the agreed moment is the median of the two reports' times (the lower one)
    assert_eq!(s, PlotState::Stirring { since: U64(10_000), last_at: U64(10_000), count: 1, false_dawns: 0 });
    assert!(get_logs().iter().any(|l| l.contains("vitals_agreed") && l.contains(CORONERS[0]) && l.contains(CORONERS[1])));
    assert!(c.get_vitals_reports(pid).is_empty(), "both reports are spent");
}

#[test]
fn the_quorum_reads_each_field_on_the_harder_side() {
    let (mut c, pid) = quorum_plot(3);
    // a liar reports a thriving market; two honest coroners see a dead one
    observe_as(&mut c, CORONERS[2], &pid, alive(10_000));
    observe_as(&mut c, CORONERS[0], &pid, dead(10_010));
    let mut honest = dead(10_020);
    honest.volume_24h_usd = U64(9_500);
    honest.traders_24h = 32;
    let s = observe_as(&mut c, CORONERS[1], &pid, honest);
    assert_eq!(s, PlotState::Resting { false_dawns: 0, last_observed_at: Some(U64(10_010)) });
    let o = c.get_plot(pid.clone()).unwrap().last_observation.unwrap();
    assert_eq!(o.t, U64(10_010), "the median report's time");
    assert_eq!((o.liquidity_usd.0, o.volume_24h_usd.0, o.traders_24h), (8_000, 9_500, 32));
    assert_eq!((o.market_cap_usd.0, o.flagged_share_bps), (60_000, 2_000));

    // and when the coin does live, a liar cannot hold it down
    observe_as(&mut c, CORONERS[0], &pid, alive(10_200));
    observe_as(&mut c, CORONERS[2], &pid, dead(10_210));
    let s = observe_as(&mut c, CORONERS[1], &pid, alive(10_220));
    assert!(matches!(s, PlotState::Stirring { count: 1, .. }));
    let o = c.get_plot(pid).unwrap().last_observation.unwrap();
    assert_eq!((o.liquidity_usd.0, o.volume_24h_usd.0, o.flagged_share_bps), (120_000, 400_000, 500));
}

#[test]
fn reports_of_another_moment_do_not_count() {
    let (mut c, pid) = quorum_plot(2);
    observe_as(&mut c, CORONERS[0], &pid, alive(10_000));
    // 601 s later the first report no longer describes the same market
    let s = observe_as(&mut c, CORONERS[1], &pid, alive(10_601));
    assert_eq!(s, UNTOUCHED);
    assert_eq!(c.get_vitals_reports(pid.clone()).len(), 2);
    // a fresh report from the first coroner replaces its stale one
    let s = observe_as(&mut c, CORONERS[0], &pid, alive(10_650));
    assert_eq!(s, PlotState::Stirring { since: U64(10_601), last_at: U64(10_601), count: 1, false_dawns: 0 });
    assert!(c.get_vitals_reports(pid).is_empty());
}

#[test]
fn each_report_counts_once() {
    let (mut c, pid) = quorum_plot(2);
    observe_as(&mut c, CORONERS[0], &pid, alive(10_000));
    observe_as(&mut c, CORONERS[1], &pid, alive(10_010));
    // within the age window of the second coroner's report, but that report is spent
    let s = observe_as(&mut c, CORONERS[0], &pid, alive(10_150));
    assert_eq!(s, PlotState::Stirring { since: U64(10_000), last_at: U64(10_000), count: 1, false_dawns: 0 });
    assert_eq!(c.get_plot(pid).unwrap().observations, 1);
}

#[test]
fn a_removed_coroners_report_does_not_count() {
    let (mut c, pid) = quorum_plot(2);
    observe_as(&mut c, CORONERS[2], &pid, alive(10_000));
    ctx("owner.testnet", 10_005);
    c.remove_coroner(acc(CORONERS[2]));
    let s = observe_as(&mut c, CORONERS[0], &pid, alive(10_010));
    assert_eq!(s, UNTOUCHED);
    let waiting = c.get_vitals_reports(pid);
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].coroner, acc(CORONERS[0]));
}

#[test]
fn report_vitals_waits_for_another_coroner_to_run_the_rite() {
    let (mut c, pid) = quorum_plot(2);
    ctx(CORONERS[1], 10_000);
    c.report_vitals(pid.clone(), alive(10_000), None);
    assert_eq!(c.get_plot(pid.clone()).unwrap().observations, 0);
    let s = observe_as(&mut c, CORONERS[0], &pid, alive(10_020));
    assert!(matches!(s, PlotState::Stirring { .. }));
}

#[test]
fn an_mpc_read_market_waits_for_the_quorum_before_calling_the_mpc_network() {
    let (mut c, pid) = market_plot();
    ctx("owner.testnet", NG + 11);
    c.add_coroner(acc(CORONERS[1]));
    force_quorum(2, 90);
    let (anchor, accounts) = live_accounts();

    ctx(CORONERS[0], NG + 20);
    let r = c.observe_market(pid.clone(), alive(NG + 20), NGMI_POOL.into(), anchor.clone(), accounts.clone(), None);
    assert!(matches!(r, PromiseOrValue::Value(None)), "one coroner sends nothing to the MPC network");
    assert!(c.get_pool_binding(pid.clone()).is_none());

    // the second coroner reports only its activity counts, and names the pool it read
    let mut second = alive(NG + 25);
    second.volume_24h_usd = U64(300_000);
    second.traders_24h = 300;
    ctx(CORONERS[1], NG + 25);
    c.report_vitals(pid.clone(), second, Some(NGMI_POOL.into()));

    // the first coroner's next report completes the quorum; the MPC network supplies the market
    ctx(CORONERS[0], NG + 30);
    let agreed = c.agree(&pid, alive(NG + 30), Some(NGMI_POOL.into())).expect("two coroners agree");
    assert_eq!(agreed.observation.t, U64(NG + 25), "the median of the two reports' times");
    assert_eq!((agreed.observation.volume_24h_usd.0, agreed.observation.traders_24h), (300_000, 300));
    let (_, o, binding, reading) =
        c.prepare_market(&pid, agreed.observation.clone(), NGMI_POOL.into(), anchor.clone(), accounts.clone(), None);
    assert_eq!((o.volume_24h_usd.0, o.traders_24h), (300_000, 300));
    assert_eq!((o.liquidity_usd.0, o.market_cap_usd.0), (600, 349), "liquidity and market cap come from the pool");
    assert_eq!(c.get_vitals_reports(pid.clone()).len(), 2, "nothing is spent before the MPC network answers");
    ctx("necropolis.testnet", NG + 40);
    let ok = Ok(json!({ "payload_hash": reading.proof_hash }));
    let agreement = Agreement { counted: agreed.counted(), majority: true };
    c.on_market_verified(pid.clone(), o, binding, reading, agreement, ok).unwrap();
    assert_eq!(c.get_plot(pid.clone()).unwrap().last_observation.unwrap().volume_24h_usd.0, 300_000);
    assert!(c.get_vitals_reports(pid.clone()).is_empty(), "the counted reports are spent once it confirms");

    // with the quorum met, observe_market goes to the MPC network
    ctx(CORONERS[1], NG + 200);
    c.report_vitals(pid.clone(), alive(NG + 200), Some(NGMI_POOL.into()));
    ctx(CORONERS[0], NG + 210);
    let r = c.observe_market(pid.clone(), alive(NG + 210), NGMI_POOL.into(), anchor, accounts, None);
    assert!(matches!(r, PromiseOrValue::Promise(_)));
    assert_eq!(c.get_vitals_reports(pid).len(), 2, "they wait for the MPC network's answer");
}

#[test]
fn the_default_quorum_is_one_coroner() {
    let c = contract();
    assert_eq!(c.get_quorum(), Quorum { min_coroners: 1, max_report_age_secs: 600 });
}

#[test]
#[should_panic(expected = "the quorum cannot exceed the number of coroners")]
fn the_quorum_cannot_outnumber_the_coroners() {
    let mut c = contract();
    ctx("owner.testnet", 2_000);
    c.set_quorum(Quorum { min_coroners: 2, max_report_age_secs: 600 });
}

#[test]
#[should_panic(expected = "max_report_age_secs must be between 1 and 3600")]
fn the_report_age_is_capped_at_an_hour() {
    let mut c = contract();
    ctx("owner.testnet", 2_000);
    c.set_quorum(Quorum { min_coroners: 1, max_report_age_secs: 3_601 });
}

#[test]
#[should_panic(expected = "only the owner can do this")]
fn only_the_owner_sets_the_quorum() {
    let mut c = contract();
    ctx("coroner.testnet", 2_000);
    c.set_quorum(Quorum { min_coroners: 1, max_report_age_secs: 600 });
}

#[test]
#[should_panic(expected = "the quorum needs more coroners than would remain")]
fn coroners_cannot_fall_below_the_quorum() {
    let (mut c, _) = quorum_plot(3);
    ctx("owner.testnet", 3_000);
    c.remove_coroner(acc(CORONERS[2]));
}

#[test]
#[should_panic(expected = "reports must move forward in time")]
fn a_coroner_cannot_rewind_its_report() {
    let (mut c, pid) = quorum_plot(2);
    ctx(CORONERS[0], 10_000);
    c.report_vitals(pid.clone(), alive(10_000), None);
    ctx(CORONERS[0], 10_010);
    c.report_vitals(pid, alive(9_990), None);
}

#[test]
#[should_panic(expected = "observation is in the future")]
fn reports_from_the_future_are_refused() {
    let (mut c, pid) = quorum_plot(2);
    ctx(CORONERS[0], 10_000);
    c.report_vitals(pid, alive(10_061), None);
}

#[test]
#[should_panic(expected = "only a coroner can do this")]
fn only_coroners_report_vitals() {
    let (mut c, pid) = quorum_plot(2);
    ctx("random.testnet", 10_000);
    c.report_vitals(pid, alive(10_000), None);
}

// ----------------------------------------------------------- appraisal quorum

/// A burial of MINT_OTHER, which opens a new plot, and its grave path.
fn burial(nonce: u32, weight: u64) -> (BuryArgs, String) {
    let args = pending(MINT_OTHER, SOL_OWNER_A, nonce, 1_000, weight, true).args;
    (args, grave_path(Chain::SolDevnet, MINT_OTHER, SOL_OWNER_A, nonce))
}

fn appraise_as(c: &mut Contract, coroner: &str, at: u64, nonce: u32, a: Appraisal) {
    ctx(coroner, at);
    c.appraise(Chain::SolDevnet, MINT_OTHER.into(), SOL_OWNER_A.into(), nonce, a);
}

#[test]
fn the_default_quorum_lets_one_coroner_register_a_burial() {
    let mut c = contract();
    let (args, path) = burial(7, 50_000_000);
    ctx("coroner.testnet", 3_000);
    assert!(matches!(c.bury(args), PromiseOrValue::Promise(_)));
    let p = c.get_pending(path.clone()).unwrap();
    assert_eq!(p.args.appraisal.weight_usd_e6.0, 50_000_000);
    assert!(c.get_appraisals(path).is_empty());
}

#[test]
fn one_coroner_cannot_register_a_burial_that_needs_two() {
    let (mut c, _) = quorum_plot(2);
    let (args, path) = burial(7, 50_000_000);
    ctx(CORONERS[0], 3_000);
    assert!(matches!(c.bury(args.clone()), PromiseOrValue::Value(None)));
    assert!(c.get_pending(path.clone()).is_none());
    assert!(get_logs().iter().any(|l| l.contains("awaiting_appraisals")));
    assert_eq!(c.get_appraisals(path.clone()).len(), 1);

    // a second coroner appraises lower; appraising alone registers nothing
    let mut second = appraisal(20_000_000, true);
    second.death_score = 70;
    appraise_as(&mut c, CORONERS[1], 3_010, 7, second);
    assert!(c.get_pending(path.clone()).is_none());

    // the first coroner's next bury completes the quorum
    ctx(CORONERS[0], 3_020);
    assert!(matches!(c.bury(args), PromiseOrValue::Promise(_)));
    assert!(get_logs().iter().any(|l| l.contains("appraisal_agreed")));
    let a = c.get_pending(path.clone()).unwrap().args.appraisal;
    assert_eq!((a.weight_usd_e6.0, a.death_score), (20_000_000, 70));
    assert!(c.get_appraisals(path).is_empty(), "both appraisals are spent");
}

#[test]
fn a_lying_appraiser_cannot_inflate_a_grave() {
    let (mut c, _) = quorum_plot(3);
    let mut lie = appraisal(900_000_000, true);
    lie.death_score = 100;
    lie.plot = Some(PlotBaseline { baseline_mcap_usd: U64(1), peak_daily_volume_usd: U64(1), weight_cap_usd_e6: U64(u64::MAX) });
    appraise_as(&mut c, CORONERS[2], 3_000, 7, lie);
    appraise_as(&mut c, CORONERS[1], 3_005, 7, appraisal(40_000_000, true));
    let (args, path) = burial(7, 50_000_000);
    ctx(CORONERS[0], 3_010);
    c.bury(args);
    let a = c.get_pending(path).unwrap().args.appraisal;
    // every number is one an honest coroner gave
    assert_eq!((a.weight_usd_e6.0, a.value_usd_e6.0, a.death_score), (50_000_000, 50_000_000, 91));
    let b = a.plot.unwrap();
    assert_eq!((b.baseline_mcap_usd.0, b.peak_daily_volume_usd.0, b.weight_cap_usd_e6.0), (40_000, 900_000, 1_000_000_000));
}

#[test]
fn stale_appraisals_do_not_count() {
    let (mut c, _) = quorum_plot(2);
    appraise_as(&mut c, CORONERS[1], 3_000, 7, appraisal(40_000_000, true));
    let (args, path) = burial(7, 50_000_000);
    ctx(CORONERS[0], 3_601);
    assert!(matches!(c.bury(args.clone()), PromiseOrValue::Value(None)));
    appraise_as(&mut c, CORONERS[1], 3_650, 7, appraisal(40_000_000, true));
    ctx(CORONERS[0], 3_660);
    assert!(matches!(c.bury(args), PromiseOrValue::Promise(_)));
    assert!(c.get_pending(path).is_some());
}

#[test]
fn a_new_plot_counts_only_appraisals_with_a_baseline() {
    let (mut c, _) = quorum_plot(2);
    appraise_as(&mut c, CORONERS[1], 3_000, 7, appraisal(40_000_000, false));
    let (args, path) = burial(7, 50_000_000);
    ctx(CORONERS[0], 3_010);
    assert!(matches!(c.bury(args), PromiseOrValue::Value(None)));
    assert_eq!(c.get_appraisals(path).len(), 2, "listed, but the one without a baseline does not count");
}

#[test]
fn a_burial_into_an_open_plot_needs_no_baseline() {
    let (mut c, _) = quorum_plot(2);
    ctx(CORONERS[1], 3_000);
    c.appraise(Chain::SolDevnet, MINT_DEAD.into(), SOL_OWNER_B.into(), 9, appraisal(40_000_000, false));
    let args = pending(MINT_DEAD, SOL_OWNER_B, 9, 1_000, 50_000_000, false).args;
    ctx(CORONERS[0], 3_010);
    assert!(matches!(c.bury(args), PromiseOrValue::Promise(_)));
    let a = c.get_pending(grave_path(Chain::SolDevnet, MINT_DEAD, SOL_OWNER_B, 9)).unwrap().args.appraisal;
    assert_eq!(a.weight_usd_e6.0, 40_000_000);
    assert!(a.plot.is_none());
}

#[test]
#[should_panic(expected = "this grave address is already registered")]
fn a_registered_burial_takes_no_more_appraisals() {
    let mut c = contract();
    let (args, _) = burial(7, 50_000_000);
    ctx("coroner.testnet", 3_000);
    c.bury(args);
    appraise_as(&mut c, "coroner.testnet", 3_010, 7, appraisal(1, true));
}

#[test]
#[should_panic(expected = "only a coroner can do this")]
fn only_coroners_appraise() {
    let mut c = contract();
    appraise_as(&mut c, "random.testnet", 3_000, 7, appraisal(1, true));
}


// ------------------------------------------------------ v2 review findings
//
// One test (or more) per finding of the review of v2 at e0476d6. Each was
// written against that code first, where it failed, then the fix made it pass.

const CORONER_D: &str = "coroner-d.testnet";
/// After the live NGMI pool opened for trading (its open_time is 1_794_319_724).
const NG: u64 = 1_794_400_000;

/// Write the quorum the way an earlier version of the contract could have
/// stored it: `set_quorum` now refuses some of these settings.
fn force_quorum(min_coroners: u8, max_report_age_secs: u32) {
    raw_set(QUORUM_KEY, &Quorum { min_coroners, max_report_age_secs });
}

/// The NGMI plot on the devnet CPMM with tUSDC, watched by four coroners.
fn ngmi_plot() -> (Contract, String) {
    let mut c = contract();
    ctx("necropolis.testnet", NG);
    c.inter(pending(NGMI, SOL_OWNER_A, 1, 1_000_000, 50_000_000, true));
    ctx("owner.testnet", NG + 10);
    c.set_market_config(MarketConfig {
        venues: vec![VenueProgram { venue: Venue::RaydiumCpmm, program: DEVNET_CPMM.into() }],
        stable_mints: vec![StableMint { mint: TUSDC.into(), decimals: 6 }],
        sol_usd: None,
    });
    c.add_coroner(acc(CORONERS[1]));
    c.add_coroner(acc(CORONERS[2]));
    c.add_coroner(acc(CORONER_D));
    (c, plot_id(Chain::SolDevnet, NGMI))
}

/// The live NGMI pool's accounts, with the pool's open time moved to `open_time`.
fn ngmi_accounts_opening_at(open_time: u64) -> (String, Vec<AccountSnapshot>) {
    let (anchor, mut accounts) = live_accounts();
    accounts[0].data.0[373..381].copy_from_slice(&open_time.to_le_bytes());
    (anchor, accounts)
}

// Finding 1 (high): a completing coroner could bind any pool, forever.

#[test]
#[should_panic(expected = "has not opened")]
fn a_pool_that_has_not_opened_cannot_be_bound() {
    let (c, pid) = ngmi_plot();
    ctx(CORONERS[0], NG + 20);
    let (anchor, accounts) = ngmi_accounts_opening_at(NG + 3_600);
    c.prepare_market(&pid, alive(NG + 20), NGMI_POOL.into(), anchor, accounts, None);
}

#[test]
#[should_panic(expected = "name this pool")]
fn one_coroner_cannot_bind_a_pool_the_others_did_not_name() {
    let (mut c, pid) = ngmi_plot();
    force_quorum(2, 90);
    ctx(CORONERS[1], NG + 15);
    c.report_vitals(pid.clone(), alive(NG + 15), None);
    // the second report completes the quorum, and would bind the pool its coroner alone chose
    let (anchor, accounts) = live_accounts();
    ctx(CORONERS[0], NG + 20);
    let _ = c.observe_market(pid, alive(NG + 20), NGMI_POOL.into(), anchor, accounts, None);
}

/// The NGMI plot bound to its pool, then a quorum of three, `naming` of whose
/// other coroners report the coin in another pool (the same accounts, under
/// another address) before the first coroner reads it there.
fn move_ngmi(naming: usize) -> (Contract, String, PoolBinding, Observation, MarketReading) {
    let (mut c, pid) = ngmi_plot();
    let (anchor, accounts) = live_accounts();
    ctx(CORONERS[0], NG + 20);
    let (_, o, binding, reading) = c.prepare_market(&pid, alive(NG + 20), NGMI_POOL.into(), anchor.clone(), accounts.clone(), None);
    ctx("necropolis.testnet", NG + 30);
    verified(&mut c, &pid, o, binding, reading).unwrap();
    force_quorum(3, 90);
    for (who, t) in [(CORONERS[1], NG + 200), (CORONERS[2], NG + 205)].into_iter().take(naming) {
        ctx(who, t);
        c.report_vitals(pid.clone(), alive(t), Some(SOL_OWNER_B.into()));
    }
    ctx(CORONERS[0], NG + 210);
    let (_, o, binding, reading) = c.prepare_market(&pid, alive(NG + 210), SOL_OWNER_B.into(), anchor, accounts, None);
    (c, pid, binding, o, reading)
}

#[test]
fn a_quorum_can_move_a_plot_to_another_pool() {
    let (mut c, pid, binding, o, reading) = move_ngmi(2);
    assert_eq!(binding.migrated_from.as_deref(), Some(NGMI_POOL));
    ctx("necropolis.testnet", NG + 220);
    verified(&mut c, &pid, o, binding, reading).unwrap();
    assert_eq!(c.get_pool_binding(pid).unwrap().pool, SOL_OWNER_B);
}

#[test]
#[should_panic(expected = "bound to a different pool")]
fn two_of_a_quorum_of_three_cannot_move_a_plot() {
    move_ngmi(1);
}

// Finding 2 (high): one liar could strand Solana graves through `decimals`.

/// A grave's SPL token account: `amount` of `mint`, owned by `grave`, initialised, no delegate.
fn spl_account_hex(mint: &str, grave: &str, amount: u64) -> String {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(&solana::b58(mint).unwrap());
    d[32..64].copy_from_slice(&solana::b58(grave).unwrap());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    hex::encode(d)
}

/// An initialised SPL mint with `decimals` and no mint authority.
fn spl_mint_hex(decimals: u8) -> String {
    let mut d = vec![0u8; 82];
    d[36..44].copy_from_slice(&1_000_000_000u64.to_le_bytes());
    d[44] = decimals;
    d[45] = 1;
    hex::encode(d)
}

#[test]
fn a_lying_appraiser_cannot_set_a_graves_decimals() {
    let (mut c, _) = quorum_plot(2);
    force_quorum(2, 600);
    // in this test the MPC network derives SOL_OWNER_B as the grave's address
    let grave = SOL_OWNER_B;
    let (mut args, path) = burial(7, 50_000_000);
    args.deposit = DepositProof::Solana {
        tx_signature: bs58::encode([7u8; 64]).into_string(),
        token_account: MINT_DEAD.into(),
        account_program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".into(),
        account_data_hex: spl_account_hex(MINT_OTHER, grave, 1_000),
        mint_data_hex: spl_mint_hex(6),
    };
    let mut lie = appraisal(50_000_000, true);
    lie.decimals = 0;
    appraise_as(&mut c, CORONERS[1], 3_000, 7, lie);
    ctx(CORONERS[0], 3_010);
    assert!(matches!(c.bury(args), PromiseOrValue::Promise(_)));
    ctx("necropolis.testnet", 3_020);
    let _ = c.on_grave_address(path.clone(), Ok(format!("ed25519:{}", grave)));
    let expected = c.get_pending(path.clone()).unwrap().expected_hash.unwrap();
    ctx("necropolis.testnet", 3_030);
    let id = c.on_deposit_verified(path, Ok(json!({ "payload_hash": expected }))).expect("the deposit is verified");
    assert_eq!(c.get_grave(id).unwrap().decimals, 6, "decimals come from the mint, not from the appraisers");
    assert_eq!(c.get_plot(plot_id(Chain::SolDevnet, MINT_OTHER)).unwrap().decimals, 6);
}

// Finding 3 (high): with a quorum of two, one liar vetoes every rising.

#[test]
#[should_panic(expected = "a quorum of two")]
fn a_quorum_of_two_is_refused() {
    let (mut c, _) = quorum_plot(1);
    ctx("owner.testnet", 3_000);
    c.set_quorum(Quorum { min_coroners: 2, max_report_age_secs: 90 });
}

#[test]
#[should_panic(expected = "too few coroners for this quorum")]
fn a_quorum_needs_room_for_a_silent_coroner() {
    let (mut c, _) = quorum_plot(1);
    ctx("owner.testnet", 3_000);
    // three of three: one coroner who stays silent stops everything
    c.set_quorum(Quorum { min_coroners: 3, max_report_age_secs: 90 });
}

#[test]
#[should_panic(expected = "out of range")]
fn an_absurd_plot_baseline_is_refused() {
    let (mut c, _) = quorum_plot(1);
    let mut a = appraisal(50_000_000, true);
    a.plot.as_mut().unwrap().peak_daily_volume_usd = U64(u64::MAX);
    appraise_as(&mut c, CORONERS[1], 3_000, 7, a);
}

// Finding 4 (medium-high): the completer could throw away honest reports.

#[test]
fn a_failed_mpc_read_keeps_every_report() {
    let (mut c, pid) = ngmi_plot();
    force_quorum(2, 90);
    ctx(CORONERS[1], NG + 15);
    c.report_vitals(pid.clone(), alive(NG + 15), Some(NGMI_POOL.into()));
    let (anchor, accounts) = live_accounts();
    ctx(CORONERS[0], NG + 20);
    let r = c.observe_market(pid.clone(), alive(NG + 20), NGMI_POOL.into(), anchor.clone(), accounts.clone(), None);
    assert!(matches!(r, PromiseOrValue::Promise(_)), "the quorum is met, so the MPC network is asked");
    // the MPC network times out
    let (_, o, binding, reading) = c.prepare_market(&pid, alive(NG + 20), NGMI_POOL.into(), anchor, accounts, None);
    ctx("necropolis.testnet", NG + 140);
    assert!(c.on_market_verified(pid.clone(), o, binding, reading, agreement(), Err(PromiseError::Failed)).is_none());
    assert_eq!(c.get_vitals_reports(pid).len(), 2, "both reports wait for the next attempt");
}

// Finding 5 (medium): the completer chose the combined timestamp.

#[test]
fn the_completer_cannot_choose_the_moment() {
    let (mut c, pid) = quorum_plot(3);
    observe_as(&mut c, CORONERS[0], &pid, alive(10_000));
    observe_as(&mut c, CORONERS[1], &pid, alive(10_010));
    // the third coroner stamps its report as late as the clock allows
    ctx(CORONERS[2], 10_020);
    let s = c.observe(pid, alive(10_080));
    assert_eq!(s, PlotState::Stirring { since: U64(10_010), last_at: U64(10_010), count: 1, false_dawns: 0 });
}

#[test]
#[should_panic(expected = "well inside the rite's gap")]
fn the_report_window_stays_well_inside_the_rites_gap() {
    let (mut c, _) = quorum_plot(1);
    ctx("owner.testnet", 3_000);
    c.add_coroner(acc(CORONER_D));
    // testnet terms allow 180 s between readings; a 600 s window lets old reports pass as new ones
    c.set_quorum(Quorum { min_coroners: 3, max_report_age_secs: 600 });
}

// Finding 7 (medium): the rising looped over every grave of the plot.

/// Gas used by the reading that makes a plot rise while `graves` of its graves hold BONES.
fn rising_gas(graves: u32) -> u64 {
    let mut c = contract();
    ctx("owner.testnet", 1_500);
    c.bones_genesis();
    for n in 0..graves {
        ctx("necropolis.testnet", 2_000 + n as u64);
        c.inter(pending(MINT_DEAD, SOL_OWNER_A, n, 1_000, 1_000_000, n == 0));
    }
    // a grave in another plot keeps BONES in supply after the rising
    ctx("necropolis.testnet", 3_000);
    c.inter(pending(MINT_OTHER, SOL_OWNER_B, 0, 1_000, 1_000_000, true));
    let pid = plot_id(Chain::SolDevnet, MINT_DEAD);
    for t in [10_000, 10_150, 10_300] {
        ctx("coroner.testnet", t);
        c.observe(pid.clone(), alive(t));
    }
    ctx("coroner.testnet", 10_400);
    let before = env::used_gas().as_gas();
    let s = c.observe(pid, alive(10_400));
    assert!(matches!(s, PlotState::Risen { .. }));
    env::used_gas().as_gas() - before
}

#[test]
fn a_rising_costs_the_same_however_many_graves_hold_bones() {
    // each measurement on its own thread: the test VM keeps storage per thread
    let gas = |graves| std::thread::spawn(move || rising_gas(graves)).join().unwrap();
    let (few, many) = (gas(1), gas(60));
    assert!(few > 0, "the test VM counts gas");
    assert!(many < few + 1_000_000_000_000, "60 BONES graves cost {} gas more than one", many.saturating_sub(few));
}

#[test]
fn a_risings_burns_count_at_once_and_are_written_down_later() {
    let (mut c, _a, _b) = bones_cemetery();
    rise(&mut c, MINT_DEAD, 10_000);
    // every view nets the burn out before anyone writes it down
    assert_eq!(c.ft_balance_of(gacct(0)).0, 0);
    assert_eq!(c.get_bones_balance_at(gacct(0), 0).0, 0);
    let gb = c.get_grave_bones(0).unwrap();
    assert_eq!((gb.burned.0, gb.settled), (10_000_000, true));
    let burned = |c: &Contract| c.get_grave_history(0).into_iter().filter(|h| h.kind == "bones_burned").count();
    assert_eq!(burned(&c), 1, "the history shows the burn at the rising");
    // anyone writes it down, once
    ctx("anyone.testnet", 11_000);
    assert_eq!(c.settle_grave_bones(vec![0, 1, 7]), 1, "grave 1's coin has not risen; grave 7 does not exist");
    assert!(get_logs().iter().any(|l| l.contains("ft_burn")));
    assert_eq!(c.settle_grave_bones(vec![0]), 0);
    assert_eq!(burned(&c), 1);
    let at = c.get_events()[0].at;
    assert_eq!(c.get_grave_history(0).into_iter().find(|h| h.kind == "bones_burned").unwrap().at, at);
    assert_eq!((c.ft_balance_of(gacct(0)).0, c.get_bones_balance_at(gacct(0), 0).0), (0, 0));
    assert_eq!(c.get_grave_bones(0).unwrap(), gb);
    assert_eq!(c.ft_total_supply().0, 30_000_000);
}

#[test]
fn bones_sent_to_a_risen_grave_after_its_rising_are_its_own() {
    let (mut c, _a, _b) = bones_cemetery();
    rise(&mut c, MINT_DEAD, 10_000);
    // grave 1's account sends BONES to grave 0's after grave 0's coin rose
    ctx("necropolis.testnet", 11_000);
    c.bones_transfer_internal(&gacct(1), &gacct(0), 4_000_000, None);
    assert_eq!(c.ft_balance_of(gacct(0)).0, 4_000_000, "only what it held at the rising burned");
    assert_eq!(c.get_grave_bones(0).unwrap().burned.0, 10_000_000);
    assert_eq!(c.ft_total_supply().0, 30_000_000);
}

#[test]
#[should_panic(expected = "at most 50 graves")]
fn settling_takes_at_most_fifty_graves_a_call() {
    let (mut c, _a, _b) = bones_cemetery();
    c.settle_grave_bones((0..51).collect());
}

// Finding 8 (medium): appraisals could fill the contract's storage.

#[test]
#[should_panic(expected = "too long")]
fn appraisal_labels_are_capped() {
    let (mut c, _) = quorum_plot(1);
    let mut a = appraisal(50_000_000, true);
    a.name = "x".repeat(10_000);
    appraise_as(&mut c, CORONERS[1], 3_000, 7, a);
}

#[test]
#[should_panic(expected = "too many burials waiting")]
fn a_coroner_cannot_keep_endless_appraisals_waiting() {
    let (mut c, _) = quorum_plot(1);
    for nonce in 0..=32u32 {
        appraise_as(&mut c, CORONERS[1], 3_000 + nonce as u64, nonce, appraisal(1, true));
    }
}

#[test]
fn a_removed_coroners_appraisals_are_deleted() {
    let (mut c, _) = quorum_plot(1);
    appraise_as(&mut c, CORONERS[2], 3_000, 7, appraisal(1, true));
    let key = appraisal_key(&grave_path(Chain::SolDevnet, MINT_OTHER, SOL_OWNER_A, 7), &acc(CORONERS[2]));
    assert!(env::storage_has_key(&key));
    ctx("owner.testnet", 3_010);
    c.remove_coroner(acc(CORONERS[2]));
    assert!(!env::storage_has_key(&key), "its appraisal no longer takes storage");
}

// Finding 9 (low): per-field medians could pass a market no coroner saw.

#[test]
fn no_market_passes_that_no_coroner_saw() {
    let (mut c, pid) = quorum_plot(3);
    let mut thin = alive(10_000);
    thin.liquidity_usd = U64(10_000);
    let mut quiet = alive(10_005);
    quiet.volume_24h_usd = U64(1_000);
    let mut lonely = alive(10_010);
    lonely.traders_24h = 10;
    observe_as(&mut c, CORONERS[0], &pid, thin);
    observe_as(&mut c, CORONERS[1], &pid, quiet);
    let s = observe_as(&mut c, CORONERS[2], &pid, lonely);
    assert!(matches!(s, PlotState::Resting { .. }), "every coroner saw a dead market: {:?}", s);
}

// Finding 10 (low): the completer chose the Pyth account.

#[test]
#[should_panic(expected = "sponsored SOL/USD")]
fn only_the_sponsored_pyth_account_prices_sol() {
    let pool = market::tests::fixture("pumpswap_sol");
    let (c, pid) = mainnet_market_plot(&b58(&pool[3].key));
    ctx("coroner.testnet", PYTH_AT + 30);
    let (accounts, _) = with_pyth(&pool);
    // the same price update, posted to an account the completer chose
    c.prepare_market(&pid, alive(PYTH_AT + 30), b58(&pool[0].key), anchor(), accounts, Some(SOL_OWNER_B.into()));
}

// Finding 11 (low): market cap used a supply the token's authority can still change.

#[test]
#[should_panic(expected = "mint authority")]
fn a_mainnet_token_that_can_still_be_minted_is_refused() {
    let pool = market::tests::fixture("pumpswap_sol");
    let mint = b58(&pool[3].key);
    let mut c = contract();
    ctx("necropolis.testnet", PYTH_AT - 100);
    let mut p = pending(&mint, SOL_OWNER_A, 1, 1_000_000, 50_000_000, true);
    p.args.chain = Chain::Sol;
    c.inter(p);
    ctx("owner.testnet", PYTH_AT - 90);
    c.set_market_config(default_market_config(Network::Mainnet));
    ctx("coroner.testnet", PYTH_AT + 30);
    let (mut accounts, pyth) = with_pyth(&pool);
    // the mint still names an authority that can print more supply
    accounts[3].data.0[0] = 1;
    accounts[3].data.0[4..36].copy_from_slice(&[9u8; 32]);
    c.prepare_market(&plot_id(Chain::Sol, &mint), alive(PYTH_AT + 30), b58(&pool[0].key), anchor(), accounts, Some(pyth));
}

// Finding 12 (low): owner changes applied to reports already waiting.

#[test]
fn reports_filed_before_an_owner_change_do_not_count() {
    let (mut c, pid) = quorum_plot(1);
    ctx("owner.testnet", 3_000);
    c.add_coroner(acc(CORONER_D));
    c.set_quorum(Quorum { min_coroners: 3, max_report_age_secs: 90 });
    observe_as(&mut c, CORONERS[0], &pid, alive(10_000));
    observe_as(&mut c, CORONERS[1], &pid, alive(10_010));
    // the owner changes the coroners while those two reports wait
    ctx("owner.testnet", 10_015);
    c.add_coroner(acc("coroner-e.testnet"));
    let s = observe_as(&mut c, CORONERS[2], &pid, alive(10_020));
    assert_eq!(s, UNTOUCHED, "the two earlier reports were filed under other coroners");
    assert_eq!(c.get_vitals_reports(pid).len(), 1);
}

#[test]
fn every_owner_change_to_the_coroners_starts_a_new_epoch() {
    let (mut c, _) = quorum_plot(1);
    let e = c.get_coroner_epoch();
    ctx("owner.testnet", 3_000);
    c.add_coroner(acc(CORONER_D));
    c.add_coroner(acc(CORONER_D)); // already one: nothing changes
    assert_eq!(c.get_coroner_epoch(), e + 1);
    c.set_quorum(Quorum { min_coroners: 3, max_report_age_secs: 90 });
    assert_eq!(c.get_coroner_epoch(), e + 2);
    c.add_coroner(acc("coroner-e.testnet"));
    c.remove_coroner(acc("coroner-e.testnet"));
    assert_eq!(c.get_coroner_epoch(), e + 4);
    assert!(get_logs().iter().any(|l| l.contains("coroner_epoch")));
}

#[test]
fn anyone_can_prune_a_report_that_can_no_longer_count() {
    let (mut c, pid) = quorum_plot(1);
    ctx("owner.testnet", 3_000);
    c.add_coroner(acc(CORONER_D));
    c.add_coroner(acc("coroner-e.testnet")); // room to remove one later
    c.set_quorum(Quorum { min_coroners: 3, max_report_age_secs: 90 });
    observe_as(&mut c, CORONERS[0], &pid, alive(10_000));
    observe_as(&mut c, CORONERS[1], &pid, alive(10_005));
    let key = |who: &str| report_key(&pid, &acc(who));
    ctx("anyone.testnet", 10_006);
    assert!(!c.prune_vitals_report(pid.clone(), acc(CORONERS[0])), "a report that still counts stays");
    // one coroner is removed, then the set changes again
    ctx("owner.testnet", 10_010);
    c.remove_coroner(acc(CORONERS[1]));
    ctx("anyone.testnet", 10_011);
    assert!(c.prune_vitals_report(pid.clone(), acc(CORONERS[1])), "its coroner is gone");
    assert!(c.prune_vitals_report(pid.clone(), acc(CORONERS[0])), "filed under the old coroner set");
    assert!(!env::storage_has_key(&key(CORONERS[0])) && !env::storage_has_key(&key(CORONERS[1])));
    assert!(!c.prune_vitals_report(pid, acc(CORONERS[2])), "there was nothing to prune");
}