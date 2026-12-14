/**
 * Fixed-point money helpers.
 *
 * Every amount in Payline is an integer number of the asset's smallest unit:
 * USDC on Stellar has 7 decimals (1 USDC = 10_000_000 units) and naira has 2
 * (1 NGN = 100 kobo). Floating point never touches money.
 */

export const USDC_DECIMALS = 7;
export const NGN_DECIMALS = 2;
export const BPS_DENOMINATOR = 10_000n;

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?$/;

export class MoneyError extends Error {
  override readonly name = "MoneyError";
}

function pow10(exponent: number): bigint {
  if (!Number.isInteger(exponent) || exponent < 0) {
    throw new MoneyError(`decimals must be a non-negative integer, got ${exponent}`);
  }
  return 10n ** BigInt(exponent);
}

/**
 * Parses a non-negative decimal string into integer units.
 * Refuses more fractional digits than the asset has instead of rounding,
 * so a typo can never silently change an amount.
 */
export function parseUnits(value: string, decimals: number): bigint {
  const match = DECIMAL_PATTERN.exec(value.trim());
  if (!match) {
    throw new MoneyError(`not a non-negative decimal amount: "${value}"`);
  }
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) {
    throw new MoneyError(`"${value}" has more than ${decimals} decimal places`);
  }
  return BigInt(whole) * pow10(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/**
 * Formats integer units as a decimal string.
 * Trailing zeros are trimmed down to `minFractionDigits`.
 */
export function formatUnits(units: bigint, decimals: number, minFractionDigits = 0): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const scale = pow10(decimals);
  const whole = abs / scale;
  let fraction = (abs % scale).toString().padStart(decimals, "0");
  while (fraction.length > minFractionDigits && fraction.endsWith("0")) {
    fraction = fraction.slice(0, -1);
  }
  const body = fraction.length > 0 ? `${whole}.${fraction}` : whole.toString();
  return negative ? `-${body}` : body;
}

export const parseUsdc = (value: string): bigint => parseUnits(value, USDC_DECIMALS);
export const formatUsdc = (units: bigint): string => formatUnits(units, USDC_DECIMALS, 2);
export const parseNgn = (value: string): bigint => parseUnits(value, NGN_DECIMALS);
export const formatNgn = (kobo: bigint): string => formatUnits(kobo, NGN_DECIMALS, 2);

/** Integer division rounding up, for non-negative operands. */
export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new MoneyError("denominator must be positive");
  if (numerator < 0n) throw new MoneyError("numerator must be non-negative");
  return (numerator + denominator - 1n) / denominator;
}

/** Validates a basis-point value in [0, 10000]. */
export function assertBps(bps: number, label = "bps"): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new MoneyError(`${label} must be an integer from 0 to 10000, got ${bps}`);
  }
  return BigInt(bps);
}

/** A fee in basis points of `amount`, rounded up so the fee is never under-charged. */
export function feeFor(amount: bigint, feeBps: number): bigint {
  if (amount < 0n) throw new MoneyError("amount must be non-negative");
  return ceilDiv(amount * assertBps(feeBps, "feeBps"), BPS_DENOMINATOR);
}
