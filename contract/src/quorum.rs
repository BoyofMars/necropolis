//! Coroner quorum: no single coroner moves the rite.
//!
//! Each current coroner keeps one report per plot. The rite runs only once
//! `min_coroners` distinct coroners have reported the same moment (within
//! `max_report_age_secs` of the report that completes the quorum), and every
//! report counts once.
//!
//! The combined observation takes each field's median on the side that is
//! harder to pass: the lower median of what the rite wants high (liquidity,
//! volume, traders, market cap, price, sources) and the upper median of what
//! it wants low (the flagged-trader share). So while at least half of the
//! counted reports are honest, no field looks healthier than an honest coroner
//! saw it; with a strict honest majority, every field lies within the range
//! the honest coroners reported, so liars cannot hold a living coin down
//! either. To tolerate `f` lying coroners, set `min_coroners` to `2f + 1`.
//!
//! For MPC-read markets the NEAR MPC network replaces liquidity, price and
//! market cap; the quorum still decides volume, traders, flagged share and
//! sources.

use crate::types::Observation;
use near_sdk::json_types::{U64, U128};

/// The middle value, or the lower of the two middle values for an even count.
fn lower_median<T: Ord + Copy>(mut v: Vec<T>) -> T {
    v.sort_unstable();
    v[(v.len() - 1) / 2]
}

/// The middle value, or the higher of the two middle values for an even count.
fn upper_median<T: Ord + Copy>(mut v: Vec<T>) -> T {
    v.sort_unstable();
    v[v.len() / 2]
}

/// Whether a report measured at `report_t` describes the moment `t`.
pub fn same_moment(report_t: u64, t: u64, max_report_age_secs: u32) -> bool {
    report_t.abs_diff(t) <= max_report_age_secs as u64
}

/// Combine reports of one moment into the observation the rite runs on, at
/// time `t`. `reports` must not be empty.
pub fn combine(reports: &[Observation], t: U64) -> Observation {
    fn pick<T: Ord + Copy>(reports: &[Observation], f: impl Fn(&Observation) -> T, median: fn(Vec<T>) -> T) -> T {
        median(reports.iter().map(f).collect())
    }
    Observation {
        t,
        price_usd_e18: U128(pick(reports, |o| o.price_usd_e18.0, lower_median)),
        market_cap_usd: U64(pick(reports, |o| o.market_cap_usd.0, lower_median)),
        liquidity_usd: U64(pick(reports, |o| o.liquidity_usd.0, lower_median)),
        volume_24h_usd: U64(pick(reports, |o| o.volume_24h_usd.0, lower_median)),
        traders_24h: pick(reports, |o| o.traders_24h, lower_median),
        flagged_share_bps: pick(reports, |o| o.flagged_share_bps, upper_median),
        sources: pick(reports, |o| o.sources, lower_median),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(volume: u64, traders: u32, flagged: u16) -> Observation {
        Observation {
            t: U64(1_000),
            price_usd_e18: U128(volume as u128 * 1_000),
            market_cap_usd: U64(volume * 5),
            liquidity_usd: U64(volume / 4),
            volume_24h_usd: U64(volume),
            traders_24h: traders,
            flagged_share_bps: flagged,
            sources: (traders / 100) as u8,
        }
    }

    #[test]
    fn one_report_is_taken_as_it_is() {
        let r = report(400_000, 450, 500);
        assert_eq!(combine(&[r.clone()], U64(1_000)), r);
    }

    #[test]
    fn a_lying_coroner_cannot_lift_a_dead_coin() {
        let honest = [report(9_000, 40, 2_000), report(10_000, 45, 2_100)];
        // claims a thriving market with no flagged traders
        let liar = report(5_000_000, 9_000, 0);
        let o = combine(&[liar, honest[0].clone(), honest[1].clone()], U64(1_010));
        assert_eq!(o.t, U64(1_010));
        assert_eq!(o.volume_24h_usd, U64(10_000));
        assert_eq!(o.liquidity_usd, U64(2_500));
        assert_eq!(o.market_cap_usd, U64(50_000));
        assert_eq!(o.price_usd_e18, U128(10_000_000));
        assert_eq!(o.traders_24h, 45);
        assert_eq!(o.sources, 0);
        assert_eq!(o.flagged_share_bps, 2_000);
    }

    #[test]
    fn a_lying_coroner_cannot_hold_a_living_coin_down() {
        let honest = [report(400_000, 450, 500), report(420_000, 470, 600)];
        let liar = report(0, 0, 10_000);
        let o = combine(&[honest[0].clone(), liar, honest[1].clone()], U64(1_000));
        assert_eq!((o.volume_24h_usd, o.traders_24h, o.flagged_share_bps), (U64(400_000), 450, 600));
    }

    #[test]
    fn an_even_split_takes_the_harder_middle() {
        // two liars, two honest: nothing may look better than the best honest report
        let reports = [report(5_000_000, 9_000, 0), report(10_000, 45, 2_100), report(5_000_000, 9_000, 0), report(9_000, 40, 2_000)];
        let o = combine(&reports, U64(1_000));
        assert_eq!((o.volume_24h_usd, o.traders_24h, o.flagged_share_bps), (U64(10_000), 45, 2_000));
    }

    #[test]
    fn reports_count_together_only_near_the_same_moment() {
        assert!(same_moment(1_000, 1_600, 600));
        assert!(same_moment(1_600, 1_000, 600));
        assert!(!same_moment(1_000, 1_601, 600));
    }
}
