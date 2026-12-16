// Display helpers for the API's decimal strings. Money stays in integer units
// (bigint) end to end: USDC has 7 decimals on Stellar, naira has 2 (kobo).

export const USDC_DECIMALS = 7;
export const NGN_DECIMALS = 2;

/** "31.7984111" -> 317984111n at the given scale. Throws on anything else. */
export function toUnits(value: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) throw new Error(`Not a decimal amount: ${value}`);
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new Error(`At most ${decimals} decimals: ${value}`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/** 317984111n -> "31.7984111" at the given scale. */
export function fromUnits(units: bigint, decimals: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const fraction = (abs % base).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole}${decimals > 0 ? `.${fraction}` : ""}`;
}

/** Round half up to fewer decimals, still in integer units. */
function roundUnits(units: bigint, from: number, to: number): bigint {
  if (to >= from) return units * 10n ** BigInt(to - from);
  const step = 10n ** BigInt(from - to);
  const half = step / 2n;
  return units >= 0n ? (units + half) / step : -((-units + half) / step);
}

function group(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** A decimal string grouped with commas and shown with `shown` decimals. */
export function formatDecimal(value: string, decimals: number, shown: number): string {
  const rounded = fromUnits(roundUnits(toUnits(value, decimals), decimals, shown), shown);
  const [whole = "0", fraction] = rounded.split(".");
  return fraction === undefined ? group(whole) : `${group(whole)}.${fraction}`;
}

/** "50000.00" -> "₦50,000.00" */
export function ngn(value: string): string {
  return `₦${formatDecimal(value, NGN_DECIMALS, 2)}`;
}

/** "31.7984111" -> "31.80" for tables; pass `exact` for all 7 decimals. */
export function usdc(value: string, exact = false): string {
  return formatDecimal(value, USDC_DECIMALS, exact ? USDC_DECIMALS : 2);
}

/** Rates are 7-decimal naira per dollar; show two. */
export function rate(value: string): string {
  return formatDecimal(value, USDC_DECIMALS, 2);
}

/** 80 -> "0.80%" */
export function bps(value: number): string {
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}%`;
}

/** Parse what a person typed ("1,250.5") into a 7-decimal USDC string, or null. */
export function parseUsdcInput(typed: string): string | null {
  const clean = typed.replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,7})?$/.test(clean)) return null;
  const units = toUnits(clean, USDC_DECIMALS);
  return units > 0n ? fromUnits(units, USDC_DECIMALS) : null;
}

/** Parse typed naira ("50,000") into a 2-decimal string, or null. */
export function parseNgnInput(typed: string): string | null {
  const clean = typed.replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const units = toUnits(clean, NGN_DECIMALS);
  return units > 0n ? fromUnits(units, NGN_DECIMALS) : null;
}

export function shortAddress(address: string, keep = 4): string {
  return address.length <= keep * 2 + 1 ? address : `${address.slice(0, keep)}…${address.slice(-keep)}`;
}
