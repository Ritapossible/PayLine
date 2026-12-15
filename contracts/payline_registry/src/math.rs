//! Integer money math. Mirrors `packages/shared` exactly, so a receipt
//! computed on-chain matches the preview the employer signed.

use crate::types::Error;

pub const BPS: i128 = 10_000;
/// 10^7 (USDC decimals) * 10^7 (rate decimals) / 10^2 (kobo per naira).
const RATE_FACTOR: i128 = 1_000_000_000_000;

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
    let abs = numerator.abs();
    let rounded = (abs * 2 + reference) / (reference * 2);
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
    fn rejects_bad_input() {
        assert_eq!(split(0, 5000), Err(Error::InvalidAmount));
        assert_eq!(split(10, 10_001), Err(Error::InvalidBps));
        assert_eq!(executed_rate(0, 1), Err(Error::InvalidAmount));
        assert_eq!(gap_bps(0, 1), Err(Error::InvalidRate));
        assert_eq!(split(i128::MAX, 10_000), Err(Error::Overflow));
    }
}
