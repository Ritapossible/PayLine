import { BPS_DENOMINATOR, MoneyError, assertBps } from "./money.js";

export interface SplitLegs {
  /** USDC units that will be converted and paid out as naira. */
  readonly nairaLegUsdc: bigint;
  /** USDC units paid straight to the payee's wallet. */
  readonly usdcLeg: bigint;
}

/**
 * Splits a gross USDC amount between the naira leg and the USDC leg.
 *
 * The naira leg is rounded down and the remainder goes to the USDC leg, so
 * rounding dust stays with the payee in dollars and the two legs always sum
 * exactly to the gross amount.
 */
export function splitGross(grossUsdc: bigint, nairaBps: number): SplitLegs {
  if (grossUsdc < 0n) throw new MoneyError("gross amount must be non-negative");
  const bps = assertBps(nairaBps, "nairaBps");
  const nairaLegUsdc = (grossUsdc * bps) / BPS_DENOMINATOR;
  return { nairaLegUsdc, usdcLeg: grossUsdc - nairaLegUsdc };
}
