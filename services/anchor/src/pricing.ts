import { BPS_DENOMINATOR, assertBps, executedRate, feeFor, gapBps, nairaForUsdc, usdcForNaira } from "@payline/shared";

/** Smallest and largest single payout the sandbox anchor quotes, in kobo. */
export const MIN_PAYOUT_KOBO = 100_00n; // ₦100
export const MAX_PAYOUT_KOBO = 5_000_000_00n; // ₦5,000,000

export class PricingError extends Error {
  override readonly name = "PricingError";
}

export interface PriceInput {
  /** Naira the bank account receives, in kobo. */
  readonly amountKobo: bigint;
  /** CBN central rate, naira per USD, 7-decimal fixed point. */
  readonly referenceRate: bigint;
  /**
   * The anchor's spread below the reference rate, in bps. This is the anchor's
   * price for converting; it is published, not hidden.
   */
  readonly spreadBps: number;
  /** Payline's fee in bps of the USDC paid for the naira. Must match the contract's fee_bps. */
  readonly feeBps: number;
}

export interface Price {
  readonly amountKobo: bigint;
  /** USDC (7 decimals) that buys the naira. This is what the receipt calls usdc_paid. */
  readonly payUsdc: bigint;
  /** Payline's fee, a separate line, never inside the rate. */
  readonly feeUsdc: bigint;
  /** What the payer sends: payUsdc + feeUsdc. */
  readonly totalUsdc: bigint;
  /** The rate the anchor offers before rounding. */
  readonly offeredRate: bigint;
  /**
   * The rate actually delivered, computed exactly as the contract computes it
   * from (payUsdc, amountKobo). This is the number on the receipt.
   */
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  /** Basis points below the reference rate; positive means fewer naira than CBN. */
  readonly gapBps: number;
}

/**
 * Prices a fixed naira payout. Every step is integer math and rounds in the
 * anchor's favour, never against the payee: the offered rate is rounded down
 * and the USDC needed (and the fee on it) rounded up, so the bank account
 * always gets the full naira amount quoted and the payer pays at most a unit
 * more than the exact price.
 */
export function priceNairaPayout(input: PriceInput): Price {
  const { amountKobo, referenceRate } = input;
  if (amountKobo < MIN_PAYOUT_KOBO) throw new PricingError("amount is below the ₦100 minimum");
  if (amountKobo > MAX_PAYOUT_KOBO) throw new PricingError("amount is above the ₦5,000,000 sandbox maximum");
  if (referenceRate <= 0n) throw new PricingError("reference rate must be positive");
  const spread = assertBps(input.spreadBps, "spreadBps");
  if (spread >= BPS_DENOMINATOR) throw new PricingError("spread must be below 100%");

  const offeredRate = (referenceRate * (BPS_DENOMINATOR - spread)) / BPS_DENOMINATOR;
  if (offeredRate <= 0n) throw new PricingError("offered rate rounds to zero");
  const payUsdc = usdcForNaira(amountKobo, offeredRate);
  const feeUsdc = feeFor(payUsdc, input.feeBps);
  const delivered = executedRate(payUsdc, amountKobo);

  return {
    amountKobo,
    payUsdc,
    feeUsdc,
    totalUsdc: payUsdc + feeUsdc,
    offeredRate,
    executedRate: delivered,
    referenceRate,
    gapBps: gapBps(referenceRate, delivered),
  };
}

/**
 * Prices one payroll naira leg: an exact USDC amount (the payee's naira share
 * of their gross pay) sold for naira. The naira are rounded down from the
 * offered rate, so the anchor never promises more than the USDC buys. There is
 * no fee here: the contract charges Payline's fee on the gross amount.
 */
export function pricePayrollLeg(input: { readonly sellUsdc: bigint; readonly referenceRate: bigint; readonly spreadBps: number }): Price {
  const { sellUsdc, referenceRate } = input;
  if (sellUsdc <= 0n) throw new PricingError("the naira leg must be a positive USDC amount");
  if (referenceRate <= 0n) throw new PricingError("reference rate must be positive");
  const spread = assertBps(input.spreadBps, "spreadBps");
  if (spread >= BPS_DENOMINATOR) throw new PricingError("spread must be below 100%");

  const offeredRate = (referenceRate * (BPS_DENOMINATOR - spread)) / BPS_DENOMINATOR;
  if (offeredRate <= 0n) throw new PricingError("offered rate rounds to zero");
  const amountKobo = nairaForUsdc(sellUsdc, offeredRate);
  if (amountKobo < MIN_PAYOUT_KOBO) throw new PricingError("the naira leg is below the ₦100 minimum");
  if (amountKobo > MAX_PAYOUT_KOBO) throw new PricingError("the naira leg is above the ₦5,000,000 sandbox maximum");
  const delivered = executedRate(sellUsdc, amountKobo);
  return {
    amountKobo,
    payUsdc: sellUsdc,
    feeUsdc: 0n,
    totalUsdc: sellUsdc,
    offeredRate,
    executedRate: delivered,
    referenceRate,
    gapBps: gapBps(referenceRate, delivered),
  };
}

/**
 * Prices a payout from the USDC the payer sends, fee included (SEP-38
 * `sell_amount`). The USDC that buys naira is the most that leaves room for
 * Payline's fee on it; the naira are rounded down from the offered rate. Any
 * unit left over (at most 0.0000001 USDC) goes to the fee line, so the fee is
 * never under-charged and the payer sends exactly `sellUsdc`.
 */
export function priceSellUsdc(input: { readonly sellUsdc: bigint; readonly referenceRate: bigint; readonly spreadBps: number; readonly feeBps: number }): Price {
  const { sellUsdc, referenceRate } = input;
  if (sellUsdc <= 0n) throw new PricingError("the amount must be a positive USDC amount");
  if (referenceRate <= 0n) throw new PricingError("reference rate must be positive");
  const spread = assertBps(input.spreadBps, "spreadBps");
  if (spread >= BPS_DENOMINATOR) throw new PricingError("spread must be below 100%");
  const feeBps = assertBps(input.feeBps, "feeBps");

  const fits = (pay: bigint) => pay >= 0n && pay + feeFor(pay, input.feeBps) <= sellUsdc;
  let payUsdc = (sellUsdc * BPS_DENOMINATOR) / (BPS_DENOMINATOR + feeBps);
  while (fits(payUsdc + 1n)) payUsdc += 1n;
  while (payUsdc > 0n && !fits(payUsdc)) payUsdc -= 1n;
  if (payUsdc <= 0n) throw new PricingError("the amount is too small to pay the fee");

  const offeredRate = (referenceRate * (BPS_DENOMINATOR - spread)) / BPS_DENOMINATOR;
  if (offeredRate <= 0n) throw new PricingError("offered rate rounds to zero");
  const amountKobo = nairaForUsdc(payUsdc, offeredRate);
  if (amountKobo < MIN_PAYOUT_KOBO) throw new PricingError("amount is below the ₦100 minimum");
  if (amountKobo > MAX_PAYOUT_KOBO) throw new PricingError("amount is above the ₦5,000,000 sandbox maximum");
  const delivered = executedRate(payUsdc, amountKobo);
  return {
    amountKobo,
    payUsdc,
    feeUsdc: sellUsdc - payUsdc,
    totalUsdc: sellUsdc,
    offeredRate,
    executedRate: delivered,
    referenceRate,
    gapBps: gapBps(referenceRate, delivered),
  };
}

/** What a quote fixes: the naira the bank account receives, or the USDC the payer sends. */
export type QuoteAmount = { readonly buyKobo: bigint } | { readonly sellUsdc: bigint };

export function priceAmount(amount: QuoteAmount, input: { readonly referenceRate: bigint; readonly spreadBps: number; readonly feeBps: number }): Price {
  return "buyKobo" in amount ? priceNairaPayout({ ...input, amountKobo: amount.buyKobo }) : priceSellUsdc({ ...input, sellUsdc: amount.sellUsdc });
}

