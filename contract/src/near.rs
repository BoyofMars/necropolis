//! NEAR tokens: bury a NEP-141 coin on NEAR itself.
//!
//! A Solana or Base burial needs the MPC network to read the deposit on another
//! chain. A NEAR token needs nothing of the kind: the holder sends it to this
//! contract with `ft_transfer_call`, and NEAR guarantees the tokens arrived
//! before the token contract calls `ft_on_transfer` here.
//!
//! The appraisal comes first. A quorum of coroners appraises the exact burial
//! (token, sender, nonce and amount) with `appraise_near`; then the holder's
//! `ft_transfer_call` with that nonce and amount registers the grave in the
//! same call. Without a quorum, `ft_on_transfer` hands the whole amount back
//! (NEP-141 refunds what the receiver didn't use), so a NEAR burial either
//! becomes a grave or comes straight back: nothing waits half-done.
//!
//! The contract holds every NEAR grave's tokens in its own balance and is the
//! ossuary for NEAR. A raise or claim is a plain `ft_transfer` from it, with
//! no MPC signature, preceded by a `storage_deposit` so the recipient is
//! registered with the token. Payouts are marked before they leave, since all
//! of a token's graves share one balance, and released if the transfer fails.
//!
//! State lives under `nr:` keys and existing maps, so no migration.

use near_sdk::json_types::{U64, U128};
use near_sdk::serde_json::{self, json};
use near_sdk::{AccountId, Gas, NearToken, Promise, PromiseOrValue, PromiseResult, env, near, require};

use crate::*;

/// How long a NEAR-token appraisal waits for the holder's transfer. It binds
/// the exact amount and sender, so only the price can go stale.
pub const NEAR_APPRAISAL_SECS: u64 = 600;
/// Attached to `storage_deposit` for a payout's recipient. With
/// `registration_only` the token refunds everything above its minimum, and all
/// of it if the recipient is already registered.
const PAYOUT_STORAGE: NearToken = NearToken::from_millinear(13);
const GAS_STORAGE_DEPOSIT: Gas = Gas::from_tgas(10);
const GAS_FT_TRANSFER: Gas = Gas::from_tgas(15);
const GAS_ON_NEAR_PAID: Gas = Gas::from_tgas(20);

/// The `msg` of a burial's `ft_transfer_call`.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct NearBurialMsg {
    pub nonce: u32,
    pub epitaph: Option<String>,
}

/// Where a NEAR burial stands before the holder sends it.
#[near(serializers = [json])]
#[derive(Clone, Debug)]
pub struct NearBurialStatus {
    pub path: String,
    /// appraisals that would count if the tokens arrived now
    pub appraisals: u32,
    pub needed: u32,
    pub opens_plot: bool,
    /// unix seconds when the oldest counting appraisal stops counting
    pub valid_until: Option<U64>,
    pub registered: bool,
}

/// A NEAR burial's grave path. Unlike other chains it names the amount, so an
/// appraisal of one amount can't be spent on a smaller deposit.
pub fn near_grave_path(token: &AccountId, sender: &AccountId, nonce: u32, amount: u128) -> String {
    format!("bag/v1/{}/{}/{}/{}/{}", Chain::Near.key(), token, sender, nonce, amount)
}

/// One burial per (token, sender, nonce), whatever the amount.
pub fn near_deposit_key(token: &AccountId, sender: &AccountId, nonce: u32) -> String {
    format!("{}:{}:{}:{}", Chain::Near.key(), token, sender, nonce)
}

pub(crate) fn is_near_path(path: &str) -> bool {
    path.starts_with("bag/v1/near/")
}

impl Contract {
    /// Register a NEAR burial whose tokens have arrived, or say why not. Changes
    /// nothing when it refuses.
    pub(crate) fn bury_near(&mut self, token: &AccountId, sender: &AccountId, amount: u128, msg: &str) -> Result<u64, &'static str> {
        if *token == env::current_account_id() {
            return Err("$BONES can't be buried");
        }
        if accounts::grave_id_of(sender, &env::current_account_id()).is_some() {
            return Err("a grave account can't bury");
        }
        if amount == 0 {
            return Err("nothing was buried");
        }
        let m: NearBurialMsg = serde_json::from_str(msg).map_err(|_| "msg must be {\"nonce\": n}, with an optional epitaph")?;
        if m.epitaph.as_ref().is_some_and(|e| e.chars().count() > MAX_EPITAPH) {
            return Err("epitaph is too long");
        }
        let path = near_grave_path(token, sender, m.nonce, amount);
        let deposit_key = near_deposit_key(token, sender, m.nonce);
        if self.grave_by_path.contains_key(&path) || self.deposits.contains_key(&deposit_key) {
            return Err("this burial is already registered");
        }
        let opens_plot = !self.plots.contains_key(&plot_id(Chain::Near, token.as_str()));
        let appraisal = self
            .agree_waiting_appraisals(&path, opens_plot)
            .ok_or("no quorum of coroners appraised this burial (token, sender, nonce and amount) in the last 10 minutes")?;
        if !self.ossuaries.contains_key(&Chain::Near) {
            self.ossuaries.insert(Chain::Near, env::current_account_id().to_string());
        }
        Ok(self.inter(PendingBurial {
            args: BuryArgs {
                chain: Chain::Near,
                token: token.to_string(),
                origin_owner: sender.to_string(),
                nonce: m.nonce,
                deposit: DepositProof::Near { block_height: U64(env::block_height()) },
                appraisal,
                epitaph: m.epitaph,
            },
            path,
            deposit_key,
            grave_address: Some(env::current_account_id().to_string()),
            amount: Some(U128(amount)),
            expected_hash: None,
            token_program: None,
        }))
    }

    /// Pay `amount` of NEAR token `token` from this contract: register the
    /// recipient with the token, transfer, then record the outcome under `key`.
    pub(crate) fn near_payout(&self, token: &str, recipient: &str, amount: u128, key: String) -> Promise {
        let token: AccountId = token.parse().unwrap_or_else(|_| fail("invalid token account"));
        let recipient: AccountId = recipient.parse().unwrap_or_else(|_| fail("invalid NEAR recipient"));
        require!(amount > 0, "nothing to pay");
        let register = json!({ "account_id": recipient, "registration_only": true });
        let transfer = json!({ "receiver_id": recipient, "amount": U128(amount), "memo": format!("Necropolis {}", key) });
        Promise::new(token.clone())
            .function_call("storage_deposit", register.to_string().into_bytes(), PAYOUT_STORAGE, GAS_STORAGE_DEPOSIT)
            .then(Promise::new(token).function_call(
                "ft_transfer",
                transfer.to_string().into_bytes(),
                ONE_YOCTO,
                GAS_FT_TRANSFER,
            ))
            .then(Self::ext(env::current_account_id()).with_static_gas(GAS_ON_NEAR_PAID).on_near_paid(key))
    }

    /// A payout that won't go out: free it so it can be tried again.
    pub(crate) fn release_payout(&mut self, key: &str) {
        if let Some(rest) = key.strip_prefix("share:") {
            self.claims.remove(&rest.to_string());
        } else if let Some(rest) = key.strip_prefix("bones:") {
            bones::release_bones_claim(rest);
        } else if key.starts_with("upkeep:") {
            self.claims.remove(&key.to_string());
        } else if let Some(id) = key.strip_prefix("raise:").and_then(|s| s.parse::<u32>().ok()) {
            if let Some(g) = self.graves.get_mut(id) {
                if g.chain.is_near() {
                    g.raised = false;
                }
            }
        }
    }
}

#[near]
impl Contract {
    /// Appraise a NEAR-token burial before the holder sends it. Coroners only.
    /// The appraisal binds the token, the sender, the nonce and the exact
    /// amount, and counts for `NEAR_APPRAISAL_SECS`.
    pub fn appraise_near(&mut self, token: AccountId, sender: AccountId, nonce: u32, amount: U128, appraisal: Appraisal) {
        self.assert_coroner();
        require!(token != env::current_account_id(), "$BONES can't be buried");
        require!(amount.0 > 0, "nothing to appraise");
        require!(!self.deposits.contains_key(&near_deposit_key(&token, &sender, nonce)), "this burial is already registered");
        self.record_appraisal(&near_grave_path(&token, &sender, nonce, amount.0), appraisal);
    }

    /// NEP-141 receiver: bury a NEAR token. Send it with
    /// `ft_transfer_call(receiver_id: <this contract>, amount, msg: {"nonce": n, "epitaph": "…"})`.
    /// If a quorum of coroners appraised exactly this burial, the grave is
    /// minted now and nothing is returned; otherwise the whole amount is
    /// returned to the sender.
    pub fn ft_on_transfer(&mut self, sender_id: AccountId, amount: U128, msg: String) -> PromiseOrValue<U128> {
        let token = env::predecessor_account_id();
        match self.bury_near(&token, &sender_id, amount.0, &msg) {
            Ok(_) => PromiseOrValue::Value(U128(0)),
            Err(reason) => {
                events::emit(
                    "burial_refused",
                    json!({ "chain": Chain::Near, "token": token, "sender": sender_id, "amount": amount, "reason": reason }),
                );
                PromiseOrValue::Value(amount)
            }
        }
    }

    #[private]
    pub fn on_near_paid(&mut self, key: String) -> bool {
        #[allow(deprecated)]
        let ok = matches!(env::promise_result(0), PromiseResult::Successful(_));
        if !ok {
            self.release_payout(&key);
            events::emit("payout_failed", json!({ "key": key }));
            return false;
        }
        let mut amounts = vec![];
        if let Some(mut p) = self.payouts.get(&key).cloned() {
            p.signed_at = Some(U64(now_secs()));
            amounts = p.amounts.clone();
            self.payouts.insert(key.clone(), p);
        }
        if let Some(id) = key.strip_prefix("raise:").and_then(|s| s.parse::<u64>().ok()) {
            let g = self.grave_or_panic(id);
            let symbol = self.plot_symbol(&g.plot_id);
            self.grave_log(
                id,
                "raised",
                Some(g.owner_id.clone()),
                amounts.first().map(|a| a.0),
                symbol,
                Some(format!("tithe {} stays in the ossuary", amounts.get(1).map(|a| a.0).unwrap_or(0))),
            );
        }
        events::emit("payout_sent", json!({ "key": key }));
        true
    }

    /// What a NEAR burial needs before the holder sends it, and whether it is
    /// registered already.
    pub fn get_near_burial(&self, token: AccountId, sender: AccountId, nonce: u32, amount: U128) -> NearBurialStatus {
        let path = near_grave_path(&token, &sender, nonce, amount.0);
        let opens_plot = !self.plots.contains_key(&plot_id(Chain::Near, token.as_str()));
        let counting = self.waiting_appraisals(&path, opens_plot);
        NearBurialStatus {
            appraisals: counting.len() as u32,
            needed: self.quorum().min_coroners as u32,
            opens_plot,
            valid_until: counting.iter().map(|r| r.at.0 + NEAR_APPRAISAL_SECS).min().map(U64),
            registered: self.grave_by_path.contains_key(&path) || self.deposits.contains_key(&near_deposit_key(&token, &sender, nonce)),
            path,
        }
    }
}
