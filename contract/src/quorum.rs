//! Coroner quorum: no single coroner moves the rite.
//!
//! Each current coroner keeps one report per plot. The rite runs only once
//! `min_coroners` distinct coroners have reported the same moment (within
//! `max_report_age_secs` of the report that completes the quorum, and after
//! the plot's last observation), and every report counts once. The agreed
//! moment is the median of the counted reports' times, not the completer's.
//! A report counts only under the coroner set it was filed in: any owner
//! change to the coroners or the quorum starts a new epoch.
//!
//! The combined observation takes each field's median on the side that is
//! harder to pass: the lower median of what the rite wants high (liquidity,
//! volume, traders, market cap, price, sources) and the upper median of what
//! it wants low (the flagged-trader share). So while at least half of the
//! counted reports are honest, no field looks healthier than an honest coroner
//! saw it; with a strict honest majority, every field lies within the range
//! the honest coroners reported, so liars cannot hold a living coin down
//! either. Per-field medians can still combine into a market no coroner saw,
//! so an observation is a sign of life only if most counted reports pass the
//! rite on their own too. To tolerate `f` lying coroners, set `min_coroners`
//! to `2f + 1` with at least `3f + 1` coroners (`set_quorum` enforces both).
//!
//! For MPC-read markets the NEAR MPC network replaces liquidity, price and
//! market cap; the quorum still decides volume, traders, flagged share and
//! sources, and which market the plot is bound to.
//!
//! Burial appraisals go through the same quorum, combined on the side that
//! gives a grave less: the lower median of value, weight, death score and the
//! plot's weight cap, and the upper median of the baseline market cap and
//! peak volume that a new plot must beat to rise. Decimals take the lower
//! median; a Solana burial then replaces them with the mint's own, which the
//! MPC network reads with the deposit. Symbol, name, image and model version
//! are labels and come from the registering coroner.

use crate::types::{Appraisal, Observation, PlotBaseline};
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

/// The moment a quorum's reports describe: the lower median of their times,
/// so the coroner who completes the quorum can't pick it. `reports` must not
/// be empty.
pub fn agreed_moment(reports: &[Observation]) -> U64 {
    U64(lower_median(reports.iter().map(|o| o.t.0).collect()))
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

/// Combine appraisals of one burial. `own` is the registering coroner's and
/// must be among `all`. The plot baseline is kept only if every appraisal has
/// one.
pub fn combine_appraisals(own: &Appraisal, all: &[Appraisal]) -> Appraisal {
    let bases: Vec<&PlotBaseline> = all.iter().filter_map(|a| a.plot.as_ref()).collect();
    let plot = (bases.len() == all.len()).then(|| PlotBaseline {
        baseline_mcap_usd: U64(upper_median(bases.iter().map(|b| b.baseline_mcap_usd.0).collect())),
        peak_daily_volume_usd: U64(upper_median(bases.iter().map(|b| b.peak_daily_volume_usd.0).collect())),
        weight_cap_usd_e6: U64(lower_median(bases.iter().map(|b| b.weight_cap_usd_e6.0).collect())),
    });
    Appraisal {
        symbol: own.symbol.clone(),
        name: own.name.clone(),
        image: own.image.clone(),
        model_version: own.model_version.clone(),
        decimals: lower_median(all.iter().map(|a| a.decimals).collect()),
        value_usd_e6: U64(lower_median(all.iter().map(|a| a.value_usd_e6.0).collect())),
        weight_usd_e6: U64(lower_median(all.iter().map(|a| a.weight_usd_e6.0).collect())),
        death_score: lower_median(all.iter().map(|a| a.death_score).collect()),
        plot,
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

    fn appraisal(weight: u64, death_score: u8, base: Option<(u64, u64, u64)>) -> Appraisal {
        Appraisal {
            symbol: "RUG".into(),
            name: "Rugged".into(),
            decimals: 6,
            image: None,
            value_usd_e6: U64(weight),
            weight_usd_e6: U64(weight),
            death_score,
            model_version: "dm-1.0".into(),
            plot: base.map(|(mcap, peak, cap)| PlotBaseline {
                baseline_mcap_usd: U64(mcap),
                peak_daily_volume_usd: U64(peak),
                weight_cap_usd_e6: U64(cap),
            }),
        }
    }

    #[test]
    fn a_lying_appraiser_cannot_inflate_a_grave_or_ease_a_rising() {
        let own = appraisal(50_000_000, 91, Some((40_000, 900_000, 1_000_000_000)));
        let honest = appraisal(40_000_000, 88, Some((45_000, 950_000, 800_000_000)));
        let mut liar = appraisal(900_000_000, 100, Some((1_000, 10, 1_000_000_000_000)));
        liar.decimals = 9;
        liar.symbol = "LIE".into();
        let a = combine_appraisals(&own, &[liar, own.clone(), honest]);
        // every field lands on an honest coroner's value
        assert_eq!((a.weight_usd_e6.0, a.value_usd_e6.0, a.death_score, a.decimals), (50_000_000, 50_000_000, 91, 6));
        let b = a.plot.unwrap();
        assert_eq!(b.baseline_mcap_usd.0, 40_000);
        assert_eq!(b.peak_daily_volume_usd.0, 900_000);
        assert_eq!(b.weight_cap_usd_e6.0, 1_000_000_000);
        assert_eq!(a.symbol, "RUG");
    }

    #[test]
    fn a_baseline_counts_only_if_every_appraiser_gave_one() {
        let own = appraisal(50_000_000, 91, Some((40_000, 900_000, 1_000_000_000)));
        let a = combine_appraisals(&own, &[own.clone(), appraisal(50_000_000, 91, None)]);
        assert!(a.plot.is_none());
    }

    #[test]
    fn reports_count_together_only_near_the_same_moment() {
        assert!(same_moment(1_000, 1_600, 600));
        assert!(same_moment(1_600, 1_000, 600));
        assert!(!same_moment(1_000, 1_601, 600));
    }
}
