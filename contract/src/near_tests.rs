//! NEAR-token burials and one-time raise recipients.

use super::*;
use near_sdk::test_utils::{VMContextBuilder, get_created_receipts, get_logs};
use near_sdk::testing_env;

const TOKEN: &str = "deadcoin.testnet";
const ALICE: &str = "alice.testnet";
const SOL_OWNER: &str = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_OTHER: &str = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const CORONERS: [&str; 4] = ["coroner.testnet", "coroner-b.testnet", "coroner-c.testnet", "coroner-d.testnet"];

/// Solana address of the ed25519 seed [7; 32] (implicit account ea4a6c…d22c).
const SEED7_ORIGIN: &str = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";
/// Seed 7's signature over raise_grave { grave: 0, recipient: SOL_OTHER, nonce: 0 }
/// (generated with @noble/curves).
const SEED7_RAISE_TO_OTHER: &str = "8d7a888e0a6a24fb6c1134524ed26652d1103f38db5acac521898b0a881f7c2be73d7a6e07985e37a19aae8f3c925cf58a0f79e0c885eb69b8b2a5a39dbbe60b";

fn acc(s: &str) -> AccountId {
    s.parse().unwrap()
}

fn ctx(predecessor: &str, ts_secs: u64) {
    let mut b = VMContextBuilder::new();
    b.current_account_id(acc("necropolis.testnet"))
        .predecessor_account_id(acc(predecessor))
        .block_timestamp(ts_secs * 1_000_000_000)
        .block_height(ts_secs)
        .attached_deposit(NearToken::from_yoctonear(0));
    testing_env!(b.build());
}

/// A callback's context, with the result of the promise it waited on.
fn callback(ts_secs: u64, result: PromiseResult) {
    let mut b = VMContextBuilder::new();
    b.current_account_id(acc("necropolis.testnet"))
        .predecessor_account_id(acc("necropolis.testnet"))
        .block_timestamp(ts_secs * 1_000_000_000);
    testing_env!(b.build(), near_sdk::test_vm_config(), near_sdk::RuntimeFeesConfig::test(), Default::default(), vec![result]);
}

fn contract(coroners: usize) -> Contract {
    ctx("owner.testnet", 1_000);
    Contract::new(
        acc("owner.testnet"),
        acc("v1.signer-prod.testnet"),
        Network::Testnet,
        CORONERS[..coroners].iter().map(|c| acc(c)).collect(),
        None,
    )
}

fn appraisal(weight: u64, opens: bool) -> Appraisal {
    Appraisal {
        symbol: "DEAD".into(),
        name: "Dead Coin".into(),
        decimals: 18,
        image: None,
        value_usd_e6: U64(weight),
        weight_usd_e6: U64(weight),
        death_score: 91,
        model_version: "dm-1.0".into(),
        plot: opens.then(|| PlotBaseline {
            baseline_mcap_usd: U64(40_000),
            peak_daily_volume_usd: U64(900_000),
            weight_cap_usd_e6: U64(1_000_000_000),
        }),
    }
}

fn appraise(c: &mut Contract, coroner: &str, at: u64, sender: &str, nonce: u32, amount: u128) {
    ctx(coroner, at);
    c.appraise_near(acc(TOKEN), acc(sender), nonce, U128(amount), appraisal(5_000_000, true));
}

/// The token contract calling back after the holder's `ft_transfer_call`.
fn send(c: &mut Contract, token: &str, at: u64, sender: &str, amount: u128, msg: &str) -> u128 {
    ctx(token, at);
    match c.ft_on_transfer(acc(sender), U128(amount), msg.into()) {
        PromiseOrValue::Value(v) => v.0,
        PromiseOrValue::Promise(_) => panic!("expected a value"),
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

fn rise(c: &mut Contract, pid: &str, start: u64) {
    for t in [start, start + 150, start + 300, start + 400] {
        ctx(CORONERS[0], t);
        c.observe(pid.to_string(), alive(t));
    }
    assert!(matches!(c.get_plot(pid.to_string()).unwrap().state, PlotState::Risen { .. }));
}

/// The NEAR calls a payout made: (receiver, method, args).
fn calls() -> Vec<(String, String, String)> {
    get_created_receipts()
        .into_iter()
        .flat_map(|r| {
            let to = r.receiver_id.to_string();
            r.actions.into_iter().filter_map(move |a| match a {
                near_sdk::mock::MockAction::FunctionCallWeight { method_name, args, .. } => {
                    Some((to.clone(), String::from_utf8(method_name).unwrap(), String::from_utf8(args).unwrap()))
                }
                _ => None,
            })
        })
        .collect()
}

// ------------------------------------------------------------- NEAR burials

#[test]
fn a_near_coin_sent_without_an_appraisal_goes_straight_back() {
    let mut c = contract(1);
    assert_eq!(send(&mut c, TOKEN, 2_000, ALICE, 1_000, r#"{"nonce":1}"#), 1_000);
    assert_eq!(c.graves.len(), 0);
    assert!(get_logs().iter().any(|l| l.contains("burial_refused") && l.contains("no quorum of coroners")));
}

#[test]
fn an_appraised_near_coin_becomes_a_grave_in_the_same_call() {
    let mut c = contract(1);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    let status = c.get_near_burial(acc(TOKEN), acc(ALICE), 1, U128(1_000));
    assert_eq!((status.appraisals, status.needed, status.opens_plot, status.registered), (1, 1, true, false));
    assert_eq!(status.valid_until, Some(U64(2_600)));

    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, r#"{"nonce":1,"epitaph":"gm"}"#), 0);
    let g = c.get_grave(0).unwrap();
    assert_eq!(g.chain, Chain::Near);
    assert_eq!(g.token, TOKEN);
    assert_eq!(g.owner_id, acc(ALICE));
    assert_eq!(g.origin_owner, ALICE);
    assert_eq!(g.grave_address, "necropolis.testnet");
    assert_eq!((g.amount.0, g.tithe.0, g.weight_usd_e6.0), (1_000, 200, 5_000_000));
    assert_eq!(g.epitaph.as_deref(), Some("gm"));
    assert_eq!(g.deposit_tx, "near block 2100");
    let p = c.get_plot(plot_id(Chain::Near, TOKEN)).unwrap();
    assert_eq!((p.symbol.as_str(), p.decimals, p.grave_count), ("DEAD", 18, 1));
    assert_eq!(c.get_ossuary(Chain::Near).as_deref(), Some("necropolis.testnet"));
    assert!(c.get_near_burial(acc(TOKEN), acc(ALICE), 1, U128(1_000)).registered);
    assert!(get_logs().iter().any(|l| l.contains("nft_mint")));
}

#[test]
fn an_appraisal_covers_one_amount_only() {
    let mut c = contract(1);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000_000);
    // a smaller deposit would earn the larger one's weight
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1, r#"{"nonce":1}"#), 1);
    assert_eq!(c.graves.len(), 0);
}

#[test]
fn an_appraisal_covers_one_sender_and_one_token() {
    let mut c = contract(1);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_100, "bob.testnet", 1_000, r#"{"nonce":1}"#), 1_000);
    assert_eq!(send(&mut c, "othercoin.testnet", 2_100, ALICE, 1_000, r#"{"nonce":1}"#), 1_000);
    assert_eq!(c.graves.len(), 0);
}

#[test]
fn a_near_appraisal_lapses_after_ten_minutes() {
    let mut c = contract(1);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_000 + near::NEAR_APPRAISAL_SECS + 1, ALICE, 1_000, r#"{"nonce":1}"#), 1_000);
    assert_eq!(c.graves.len(), 0);
}

#[test]
fn a_nonce_buries_once() {
    let mut c = contract(1);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, r#"{"nonce":1}"#), 0);
    // the same nonce again, even appraised at another amount
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| appraise(&mut c, CORONERS[0], 2_200, ALICE, 1, 2_000)));
    assert!(r.is_err());
    assert_eq!(send(&mut c, TOKEN, 2_300, ALICE, 1_000, r#"{"nonce":1}"#), 1_000);
    assert_eq!(c.graves.len(), 1);
}

#[test]
fn bones_and_bad_messages_come_back() {
    let mut c = contract(1);
    // $BONES sent to its own contract
    assert_eq!(send(&mut c, "necropolis.testnet", 2_000, ALICE, 1_000, r#"{"nonce":1}"#), 1_000);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, "bury me"), 1_000);
    let long = format!(r#"{{"nonce":1,"epitaph":"{}"}}"#, "x".repeat(141));
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, &long), 1_000);
    assert_eq!(c.graves.len(), 0);
    // the appraisal still waits: a good message buries
    assert_eq!(send(&mut c, TOKEN, 2_200, ALICE, 1_000, r#"{"nonce":1}"#), 0);
}

#[test]
fn a_near_burial_waits_for_the_whole_quorum() {
    let mut c = contract(4);
    ctx("owner.testnet", 1_100);
    c.set_quorum(Quorum { min_coroners: 3, max_report_age_secs: 90 });
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    appraise(&mut c, CORONERS[1], 2_010, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, r#"{"nonce":1}"#), 1_000);
    appraise(&mut c, CORONERS[2], 2_200, ALICE, 1, 1_000);
    // longer than the vitals window (90 s), inside the NEAR appraisal window
    assert_eq!(send(&mut c, TOKEN, 2_500, ALICE, 1_000, r#"{"nonce":1}"#), 0);
    assert!(get_logs().iter().any(|l| l.contains("appraisal_agreed")));
}

#[test]
fn only_coroners_appraise_near_burials() {
    let mut c = contract(1);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| appraise(&mut c, ALICE, 2_000, ALICE, 1, 1_000)));
    assert!(r.is_err());
}

#[test]
#[should_panic(expected = "NEAR coins are buried with ft_transfer_call")]
fn bury_refuses_near_coins() {
    let mut c = contract(1);
    ctx(CORONERS[0], 2_000);
    let _ = c.bury(BuryArgs {
        chain: Chain::Near,
        token: TOKEN.into(),
        origin_owner: ALICE.into(),
        nonce: 1,
        deposit: DepositProof::Near { block_height: U64(1) },
        appraisal: appraisal(5_000_000, true),
        epitaph: None,
    });
}

// ----------------------------------------------------------- NEAR payouts

fn buried_near_grave() -> Contract {
    let mut c = contract(1);
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, r#"{"nonce":1}"#), 0);
    c
}

#[test]
fn raising_a_near_grave_transfers_from_the_contract_and_marks_it_first() {
    let mut c = buried_near_grave();
    rise(&mut c, &plot_id(Chain::Near, TOKEN), 10_000);
    ctx("anyone.testnet", 11_000);
    let _ = c.raise_grave(0, None, None, None, None);
    let p = c.get_payout("raise:0".into()).unwrap();
    assert_eq!((p.chain, p.recipient.as_str()), (Chain::Near, ALICE));
    assert_eq!((p.amounts[0].0, p.amounts[1].0), (800, 200));
    assert!(p.unsigned.is_empty());
    // marked before the transfer, since every grave of the coin shares one balance
    assert!(c.get_grave(0).unwrap().raised);
    let made = calls();
    assert!(made.iter().any(|(to, m, a)| to == TOKEN && m == "storage_deposit" && a.contains(ALICE)));
    assert!(made.iter().any(|(to, m, a)| to == TOKEN && m == "ft_transfer" && a.contains(r#""amount":"800""#) && a.contains(ALICE)));

    let again = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        ctx("anyone.testnet", 11_001);
        let _ = c.raise_grave(0, None, None, None, None);
    }));
    assert!(again.is_err(), "a NEAR grave pays out once");

    callback(11_002, PromiseResult::Successful(vec![]));
    assert!(c.on_near_paid("raise:0".into()));
    assert!(c.get_payout("raise:0".into()).unwrap().signed_at.is_some());
    assert!(c.get_grave_history(0).iter().any(|e| e.kind == "raised"));
}

#[test]
fn a_failed_near_transfer_can_be_raised_again() {
    let mut c = buried_near_grave();
    rise(&mut c, &plot_id(Chain::Near, TOKEN), 10_000);
    ctx("anyone.testnet", 11_000);
    let _ = c.raise_grave(0, None, None, None, None);
    callback(11_001, PromiseResult::Failed);
    assert!(!c.on_near_paid("raise:0".into()));
    assert!(!c.get_grave(0).unwrap().raised);
    ctx("anyone.testnet", 11_002);
    let _ = c.raise_grave(0, None, None, None, None);
    assert!(c.get_grave(0).unwrap().raised);
}

#[test]
fn a_named_owner_raises_to_a_one_time_recipient_by_calling_itself() {
    let mut c = buried_near_grave();
    rise(&mut c, &plot_id(Chain::Near, TOKEN), 10_000);
    let other = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        ctx("bob.testnet", 11_000);
        let _ = c.raise_grave(0, None, None, Some("bob.testnet".into()), None);
    }));
    assert!(other.is_err(), "only the owner picks a recipient");
    ctx(ALICE, 11_001);
    let _ = c.raise_grave(0, None, None, Some("swap-deposit.testnet".into()), None);
    assert_eq!(c.get_payout("raise:0".into()).unwrap().recipient, "swap-deposit.testnet");
}

#[test]
fn near_claims_pay_from_the_contract_without_waiting_for_raises() {
    // a NEAR coin rises while a Solana grave rests: the Solana grave's BONES share pays in the NEAR coin
    let mut c = contract(1);
    ctx("owner.testnet", 1_500);
    c.bones_genesis();
    ctx("necropolis.testnet", 2_000);
    let sol_grave = c.inter(sol_pending(SOL_OWNER, 1, 1_000, 10_000_000));
    appraise(&mut c, CORONERS[0], 2_000, ALICE, 1, 1_000);
    assert_eq!(send(&mut c, TOKEN, 2_100, ALICE, 1_000, r#"{"nonce":1}"#), 0);
    rise(&mut c, &plot_id(Chain::Near, TOKEN), 10_000);
    // the NEAR grave isn't raised, but its tithe is already in the contract
    assert!(!c.get_grave(1).unwrap().raised);
    let holder = accounts::grave_account(&acc("necropolis.testnet"), sol_grave);
    ctx("anyone.testnet", 11_000);
    let _ = c.claim_bones(0, holder, None, None, None, None);
    let p = c.get_payout(format!("bones:0:{}", accounts::grave_account(&acc("necropolis.testnet"), sol_grave))).unwrap();
    assert_eq!(p.chain, Chain::Near);
    // the Solana owner's own NEAR account: the implicit account of their key
    assert_eq!(p.recipient, auth::implicit_owner(SOL_OWNER, true).unwrap().to_string());
    assert_eq!(p.amounts[0].0, 180); // the 200 tithe less 10% upkeep
    assert!(calls().iter().any(|(to, m, _)| to == TOKEN && m == "ft_transfer"));
}

// ------------------------------------------------------ one-time recipients

fn sol_pending(owner: &str, nonce: u32, amount: u128, weight: u64) -> PendingBurial {
    let path = grave_path(Chain::SolDevnet, MINT, owner, nonce);
    PendingBurial {
        args: BuryArgs {
            chain: Chain::SolDevnet,
            token: MINT.into(),
            origin_owner: owner.into(),
            nonce,
            deposit: DepositProof::Solana {
                tx_signature: format!("sig{}{}", nonce, owner),
                token_account: SOL_OTHER.into(),
                account_program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".into(),
                account_data_hex: String::new(),
                mint_data_hex: String::new(),
            },
            appraisal: Appraisal { decimals: 6, ..appraisal(weight, true) },
            epitaph: None,
        },
        path: path.clone(),
        deposit_key: format!("dep:{}", path),
        grave_address: Some(SOL_OTHER.into()),
        amount: Some(U128(amount)),
        expected_hash: Some("ab".repeat(32)),
        token_program: Some("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".into()),
    }
}

fn risen_sol_grave(owner: &str) -> Contract {
    let mut c = contract(1);
    ctx("necropolis.testnet", 2_000);
    c.inter(sol_pending(owner, 1, 1_000, 10));
    rise(&mut c, &plot_id(Chain::SolDevnet, MINT), 10_000);
    c.ossuaries.insert(Chain::SolDevnet, "11111111111111111111111111111112".into());
    c
}

fn fee() -> Option<SolanaFee> {
    Some(SolanaFee { fee_payer: SOL_OTHER.into(), blockhash: SOL_OWNER.into() })
}

#[test]
fn an_owner_can_raise_a_grave_into_a_one_time_recipient_it_signed_for() {
    let mut c = risen_sol_grave(SEED7_ORIGIN);
    ctx("sexton.testnet", 11_000); // the relayer pays; the signature is the owner's
    let _ = c.raise_grave(0, fee(), None, Some(SOL_OTHER.into()), Some(OwnerAuth { nonce: 0, signature: SEED7_RAISE_TO_OTHER.into() }));
    let p = c.get_payout("raise:0".into()).unwrap();
    assert_eq!(p.recipient, SOL_OTHER);
    assert_eq!(p.amounts[0].0, 800);
    assert!(get_logs().iter().any(|l| l.contains("raise_requested") && l.contains(SOL_OTHER)));
}

#[test]
#[should_panic(expected = "stale or reused signature nonce")]
fn a_raise_signature_is_spent_once() {
    let mut c = risen_sol_grave(SEED7_ORIGIN);
    ctx("sexton.testnet", 11_000);
    let auth = || Some(OwnerAuth { nonce: 0, signature: SEED7_RAISE_TO_OTHER.into() });
    let _ = c.raise_grave(0, fee(), None, Some(SOL_OTHER.into()), auth());
    let _ = c.raise_grave(0, fee(), None, Some(SOL_OTHER.into()), auth());
}

#[test]
#[should_panic(expected = "invalid owner signature")]
fn a_raise_signature_names_its_recipient() {
    let mut c = risen_sol_grave(SEED7_ORIGIN);
    ctx("sexton.testnet", 11_000);
    // the signature for SOL_OTHER, offered for another address
    let _ = c.raise_grave(0, fee(), None, Some(SOL_OWNER.into()), Some(OwnerAuth { nonce: 0, signature: SEED7_RAISE_TO_OTHER.into() }));
}

#[test]
#[should_panic(expected = "a wallet signature from the grave's owner is required")]
fn nobody_else_picks_a_raise_recipient() {
    let mut c = risen_sol_grave(SEED7_ORIGIN);
    ctx("sexton.testnet", 11_000);
    let _ = c.raise_grave(0, fee(), None, Some(SOL_OTHER.into()), None);
}

#[test]
fn without_a_recipient_a_raise_still_pays_the_owner_and_needs_no_signature() {
    let mut c = risen_sol_grave(SOL_OWNER);
    ctx("anyone.testnet", 11_000);
    let _ = c.raise_grave(0, fee(), None, None, None);
    assert_eq!(c.get_payout("raise:0".into()).unwrap().recipient, SOL_OWNER);
}

// ------------------------------------------------------------ recipients

#[test]
fn a_payout_address_stays_on_its_own_kind_of_chain() {
    let mut c = buried_near_grave();
    ctx(ALICE, 3_000);
    c.set_payout_address(0, "savings.testnet".into(), None);
    let g = c.get_grave(0).unwrap();
    assert_eq!(default_recipient(&g, Chain::Near).as_deref(), Some("savings.testnet"));
    // a NEAR account is no address on Base or Solana
    assert_eq!(default_recipient(&g, Chain::BaseSepolia), None);
    assert_eq!(default_recipient(&g, Chain::SolDevnet), None);
    let bad = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        ctx(ALICE, 3_001);
        c.set_payout_address(0, "Not A NEAR Account".into(), None);
    }));
    assert!(bad.is_err());
}

#[test]
fn every_owner_already_has_a_near_account() {
    let mut c = contract(1);
    ctx("necropolis.testnet", 2_000);
    c.inter(sol_pending(SOL_OWNER, 1, 1_000, 10));
    let g = c.get_grave(0).unwrap();
    assert_eq!(default_recipient(&g, Chain::Near), Some(g.owner_id.to_string()));
    assert_eq!(canonical_address(Chain::Near, "alice.testnet").as_deref(), Ok("alice.testnet"));
    assert!(canonical_address(Chain::Near, "Alice").is_err());
}

#[test]
fn an_owner_can_act_by_calling_from_its_own_account() {
    // an implicit (key-hex) owner signing a NEAR transaction itself needs no message signature
    let mut c = contract(1);
    ctx("necropolis.testnet", 2_000);
    c.inter(sol_pending(SOL_OWNER, 1, 1_000, 10));
    let owner = c.get_grave(0).unwrap().owner_id;
    ctx(owner.as_str(), 3_000);
    c.set_epitaph(0, "still here".into(), None);
    assert_eq!(c.get_grave(0).unwrap().epitaph.as_deref(), Some("still here"));
}
