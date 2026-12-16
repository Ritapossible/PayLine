//! Integer money math. Mirrors `packages/shared` exactly, so a receipt
//! computed on-chain matches the preview the employer signed.

use crate::types::Error;

pub const BPS: i128 = 10_000;
/// 10^7 (USDC decimals) * 10^7 (rate decimals) / 10^2 (kobo per naira).
const RATE_FACTOR: i128 = 1_000_000_000_000;

/// Upper bounds far above any real value, so absurd input is refused with a
/// clear error instead of reaching arithmetic limits.
/// 100 million NGN per USD, 7 decimals.
pub const MAX_RATE: i128 = 1_000_000_000_000_000;
/// 100 million USDC, 7 decimals.
pub const MAX_USDC: i128 = 1_000_000_000_000_000;
/// 10 trillion naira, in kobo.
pub const MAX_KOBO: i128 = 1_000_000_000_000_000;

pub fn check_rate(rate: i128) -> Result<i128, Error> {
    if !(1..=MAX_RATE).contains(&rate) {
        return Err(Error::InvalidRate);
    }
    Ok(rate)
}

pub fn check_usdc(units: i128) -> Result<i128, Error> {
    if !(1..=MAX_USDC).contains(&units) {
        return Err(Error::InvalidAmount);
    }
    Ok(units)
}

pub fn check_kobo(kobo: i128) -> Result<i128, Error> {
    if !(0..=MAX_KOBO).contains(&kobo) {
        return Err(Error::InvalidAmount);
    }
    Ok(kobo)
}

pub fn check_bps(bps: u32) -> Result<i128, Error> {
    if bps > 10_000 {
        return Err(Error::InvalidBps);
    }
    Ok(bps as i128)
}

/// Naira share rounded down; the remainder (dust) stays in the USDC leg.
pub fn split(gross: i128, naira_bps: u32) -> Result<(i128, i128), Error> {
    if gross <= 0 {
        return Err(Error::InvalidAmount);
    }
    let naira = gross
        .checked_mul(check_bps(naira_bps)?)
        .ok_or(Error::Overflow)?
        / BPS;
    Ok((naira, gross - naira))
}

/// Fee on top of the gross amount, rounded up so it is never under-charged.
pub fn fee(gross: i128, fee_bps: u32) -> Result<i128, Error> {
    let product = gross
        .checked_mul(check_bps(fee_bps)?)
        .ok_or(Error::Overflow)?;
    Ok((product + BPS - 1) / BPS)
}

/// Naira per USD (7 decimals) delivered for `usdc` units paid, rounded down.
pub fn executed_rate(usdc: i128, ngn_kobo: i128) -> Result<i128, Error> {
    if usdc <= 0 || ngn_kobo < 0 {
        return Err(Error::InvalidAmount);
    }
    Ok(ngn_kobo.checked_mul(RATE_FACTOR).ok_or(Error::Overflow)? / usdc)
}

/// Gap to the reference rate in bps; positive means fewer naira than the reference.
/// Rounded to the nearest bp, ties away from zero.
pub fn gap_bps(reference: i128, executed: i128) -> Result<i32, Error> {
    if reference <= 0 || executed < 0 {
        return Err(Error::InvalidRate);
    }
    let numerator = (reference - executed)
        .checked_mul(BPS)
        .ok_or(Error::Overflow)?;
    let abs = numerator.checked_abs().ok_or(Error::Overflow)?;
    let rounded = abs
        .checked_mul(2)
        .and_then(|twice| twice.checked_add(reference))
        .ok_or(Error::Overflow)?
        / reference.checked_mul(2).ok_or(Error::Overflow)?;
    let gap = if numerator < 0 { -rounded } else { rounded };
    i32::try_from(gap).map_err(|_| Error::Overflow)
}

#[cfg(test)]
mod test {
    use super::*;

    const USDC: i128 = 10_000_000;

    #[test]
    fn matches_the_typescript_vectors() {
        assert_eq!(split(1000 * USDC, 7000), Ok((700 * USDC, 300 * USDC)));
        assert_eq!(split(10, 3333), Ok((3, 7)));
        assert_eq!(fee(1, 50), Ok(1));
        assert_eq!(fee(1000 * USDC, 50), Ok(5 * USDC));
        assert_eq!(executed_rate(1000 * USDC, 158_025_000), Ok(15_802_500_000));
        assert_eq!(gap_bps(16_000_000_000, 15_802_500_000), Ok(123));
        assert_eq!(gap_bps(16_000_000_000, 16_080_000_000), Ok(-50));
        assert_eq!(gap_bps(16_000_000_000, 15_999_200_000), Ok(1));
    }

    #[test]
    fn refuses_absurd_values_and_never_overflows() {
        assert_eq!(check_rate(MAX_RATE), Ok(MAX_RATE));
        assert_eq!(check_rate(MAX_RATE + 1), Err(Error::InvalidRate));
        assert_eq!(check_rate(0), Err(Error::InvalidRate));
        assert_eq!(check_usdc(MAX_USDC + 1), Err(Error::InvalidAmount));
        assert_eq!(check_kobo(MAX_KOBO + 1), Err(Error::InvalidAmount));
        assert_eq!(check_kobo(-1), Err(Error::InvalidAmount));
        // At the bounds the math still works.
        assert!(split(MAX_USDC, 10_000).is_ok());
        assert!(fee(MAX_USDC, 10_000).is_ok());
        assert!(executed_rate(1, MAX_KOBO).is_ok());
        assert!(gap_bps(MAX_RATE, 0).is_ok());
        // Past them, an error, never a panic.
        assert_eq!(gap_bps(i128::MAX, 0), Err(Error::Overflow));
        assert_eq!(gap_bps(i128::MAX / 2, i128::MAX / 4), Err(Error::Overflow));
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(split(0, 5000), Err(Error::InvalidAmount));
        assert_eq!(split(10, 10_001), Err(Error::InvalidBps));
        assert_eq!(executed_rate(0, 1), Err(Error::InvalidAmount));
        assert_eq!(gap_bps(0, 1), Err(Error::InvalidRate));
        assert_eq!(split(i128::MAX, 10_000), Err(Error::Overflow));
    }
}
