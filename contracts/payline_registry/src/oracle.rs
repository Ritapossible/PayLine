//! The rate guard: every naira rate is checked against one oracle rate, the
//! cross rate of two SEP-40 feeds.
//!
//! The oracle rate is naira per USDC = USDC's USD price / the naira's USD price.
//! On testnet USDC's price comes from Reflector and the naira's from Payline's
//! own feed (`payline_rate_feed`), published by Payline's own key from a
//! market source that is not the CBN. So the naira side is Payline's word; an
//! independent naira feed is needed before mainnet. See `docs/ORACLE.md`.

use soroban_sdk::{contractclient, contracttype, Env};

use crate::math;
use crate::types::{Error, OracleAsset, OracleFeed, OracleRate, RateGuard};

/// How far ahead of the ledger an oracle price may be dated (seconds).
pub const MAX_CLOCK_SKEW: u64 = 300;

/// The widest band the guard may be built with, either way (20%).
pub const MAX_GUARD_BPS: u32 = 2_000;

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OraclePrice {
    pub price: i128,
    pub timestamp: u64,
}

/// The part of SEP-40 the guard reads.
#[allow(dead_code)]
#[contractclient(name = "Sep40Client")]
pub trait Sep40 {
    fn lastprice(env: Env, asset: OracleAsset) -> Option<OraclePrice>;
    fn decimals(env: Env) -> u32;
}

/// A feed's latest price, its decimals and timestamp. Any failure of the
/// oracle contract reads as `OracleUnavailable`, never as a trap.
fn read(env: &Env, feed: &OracleFeed) -> Result<(i128, u32, u64), Error> {
    let client = Sep40Client::new(env, &feed.contract);
    let price = match client.try_lastprice(&feed.asset) {
        Ok(Ok(Some(p))) => p,
        _ => return Err(Error::OracleUnavailable),
    };
    let decimals = match client.try_decimals() {
        Ok(Ok(d)) => d,
        _ => return Err(Error::OracleUnavailable),
    };
    if price.price <= 0 {
        return Err(Error::OracleUnavailable);
    }
    // Clocks differ by seconds, so a price a little ahead of the ledger counts
    // as fresh; one further ahead is refused, or it would stay "fresh" for longer
    // than `max_age`.
    let now = env.ledger().timestamp();
    if price.timestamp > now.saturating_add(MAX_CLOCK_SKEW) {
        return Err(Error::OracleFromFuture);
    }
    let age = now.saturating_sub(price.timestamp);
    if age > feed.max_age {
        return Err(Error::OracleStale);
    }
    Ok((price.price, decimals, price.timestamp))
}

/// Naira per USDC (7 decimals) from both feeds, refused when either is missing or stale.
pub fn rate(env: &Env, guard: &RateGuard) -> Result<OracleRate, Error> {
    let (ngn, ngn_decimals, ngn_timestamp) = read(env, &guard.ngn)?;
    let (usdc, usdc_decimals, usdc_timestamp) = read(env, &guard.usdc)?;
    let rate = math::cross_rate(usdc, usdc_decimals, ngn, ngn_decimals)?;
    if math::check_rate(rate).is_err() {
        return Err(Error::OracleUnavailable);
    }
    Ok(OracleRate {
        rate,
        ngn_timestamp,
        usdc_timestamp,
    })
}

fn within(oracle: i128, rate: i128, max_bps: u32) -> Result<bool, Error> {
    Ok(math::gap_bps(oracle, rate)?.unsigned_abs() <= max_bps)
}

/// The CBN reference rate must be close to the oracle rate.
pub fn check_reference(guard: &RateGuard, oracle: i128, reference: i128) -> Result<(), Error> {
    if within(oracle, reference, guard.max_reference_drift_bps)? {
        Ok(())
    } else {
        Err(Error::ReferenceOffOracle)
    }
}

/// A quote's executed rate must be close to the oracle rate.
pub fn check_executed(guard: &RateGuard, oracle: i128, executed: i128) -> Result<(), Error> {
    if within(oracle, executed, guard.max_executed_gap_bps)? {
        Ok(())
    } else {
        Err(Error::RateOffOracle)
    }
}

/// The guard's own settings must make sense.
pub fn check_guard(guard: &RateGuard) -> Result<(), Error> {
    if guard.max_reference_drift_bps > MAX_GUARD_BPS || guard.max_executed_gap_bps > MAX_GUARD_BPS {
        return Err(Error::InvalidBps);
    }
    let same_feed =
        guard.ngn.contract == guard.usdc.contract && guard.ngn.asset == guard.usdc.asset;
    if guard.ngn.max_age == 0 || guard.usdc.max_age == 0 || same_feed {
        return Err(Error::InvalidRate);
    }
    Ok(())
}
