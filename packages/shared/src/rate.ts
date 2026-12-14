import { MoneyError, NGN_DECIMALS, USDC_DECIMALS, ceilDiv } from "./money.js";

/**
 * Exchange rates are naira per one US dollar, held as fixed point with
 * RATE_DECIMALS places (1580.25 NGN/USD = 15_802_500_000n).
 */
export const RATE_DECIMALS = 7;
const RATE_SCALE = 10n ** BigInt(RATE_DECIMALS);
const USDC_SCALE = 10n ** BigInt(USDC_DECIMALS);
const NGN_SCALE = 10n ** BigInt(NGN_DECIMALS);

/** i32 bounds, matching the contract's `gap_bps: i32`. */
const I32_MIN = -(2n ** 31n);
const I32_MAX = 2n ** 31n - 1n;

/** The rate actually delivered: naira received per USDC paid, rounded down. */
export function executedRate(usdcUnits: bigint, ngnKobo: bigint): bigint {
  if (usdcUnits <= 0n) throw new MoneyError("USDC amount must be positive");
  if (ngnKobo < 0n) throw new MoneyError("naira amount must be non-negative");
  return (ngnKobo * USDC_SCALE * RATE_SCALE) / (usdcUnits * NGN_SCALE);
}

/** USDC units needed to buy `ngnKobo` at `rate`, rounded up so the payee is never short. */
export function usdcForNaira(ngnKobo: bigint, rate: bigint): bigint {
  if (rate <= 0n) throw new MoneyError("rate must be positive");
  if (ngnKobo < 0n) throw new MoneyError("naira amount must be non-negative");
  return ceilDiv(ngnKobo * USDC_SCALE * RATE_SCALE, rate * NGN_SCALE);
}

/** Naira (kobo) bought by `usdcUnits` at `rate`, rounded down. */
export function nairaForUsdc(usdcUnits: bigint, rate: bigint): bigint {
  if (rate <= 0n) throw new MoneyError("rate must be positive");
  if (usdcUnits < 0n) throw new MoneyError("USDC amount must be non-negative");
  return (usdcUnits * rate * NGN_SCALE) / (USDC_SCALE * RATE_SCALE);
}

/**
 * Gap between the reference rate and the executed rate, in basis points of
 * the reference. Positive means the payee received fewer naira than the
 * reference rate would give. Rounded to the nearest bp, ties away from zero.
 */
export function gapBps(referenceRate: bigint, executed: bigint): number {
  if (referenceRate <= 0n) throw new MoneyError("reference rate must be positive");
  if (executed < 0n) throw new MoneyError("executed rate must be non-negative");
  const numerator = (referenceRate - executed) * 10_000n;
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const rounded = (abs * 2n + referenceRate) / (referenceRate * 2n);
  const gap = negative ? -rounded : rounded;
  if (gap < I32_MIN || gap > I32_MAX) throw new MoneyError("gap out of i32 range");
  return Number(gap);
}

/** A plain-language sentence for the payslip, e.g. "You received 0.80% fewer naira than the CBN rate." */
export function describeGap(gap: number): string {
  if (gap === 0) return "You received the CBN rate exactly.";
  const pct = (Math.abs(gap) / 100).toFixed(2);
  return gap > 0
    ? `You received ${pct}% fewer naira than the CBN rate.`
    : `You received ${pct}% more naira than the CBN rate.`;
}
