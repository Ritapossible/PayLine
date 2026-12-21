import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, maskAccount } from "@payline/shared";
import type { Price } from "../pricing.js";
import type { QuoteRow, Sep38QuoteRow } from "../store.js";

/** SEP-38 asset identifiers this anchor trades: it sells naira to bank accounts for USDC. */
export function assetIds(usdcIssuer: string): { usdc: string; ngn: string } {
  return { usdc: `stellar:USDC:${usdcIssuer}`, ngn: "iso4217:NGN" };
}

/** Decimal places used for SEP-38 `price` strings (USDC per naira is a small number). */
const PRICE_DECIMALS = 12;

/**
 * `numerator / denominator` as a decimal string, rounded half up to `places`.
 * Inputs are integer units with their own decimals, so nothing passes through a float.
 */
export function ratio(numerator: bigint, numeratorDecimals: number, denominator: bigint, denominatorDecimals: number, places = PRICE_DECIMALS): string {
  if (denominator <= 0n) throw new Error("denominator must be positive");
  // value = (n / 10^nd) / (d / 10^dd) = n * 10^dd / (d * 10^nd); scaled by 10^places.
  const scaledNumerator = numerator * 10n ** BigInt(denominatorDecimals + places);
  const scaledDenominator = denominator * 10n ** BigInt(numeratorDecimals);
  const rounded = (scaledNumerator * 2n + scaledDenominator) / (scaledDenominator * 2n);
  return formatUnits(rounded, places);
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);

/** GET /price: exactly the fields SEP-38 defines (its schema refuses extra ones). */
export function priceBody(price: Pick<Price, "amountKobo" | "payUsdc" | "feeUsdc" | "totalUsdc">, ids: { usdc: string; ngn: string }) {
  return {
    total_price: ratio(price.totalUsdc, USDC_DECIMALS, price.amountKobo, NGN_DECIMALS),
    price: ratio(price.payUsdc, USDC_DECIMALS, price.amountKobo, NGN_DECIMALS),
    sell_amount: usdc(price.totalUsdc),
    buy_amount: ngn(price.amountKobo),
    fee: {
      total: usdc(price.feeUsdc),
      asset: ids.usdc,
      details: [{ name: "Payline fee", description: "A percentage of the USDC paid for the naira, shown separately and never inside the rate", amount: usdc(price.feeUsdc) }],
    },
  };
}

/** A firm SEP-38 quote, plus Payline's own fields (prefixed) for the bank account and the CBN comparison. */
export function quoteBody(quote: QuoteRow, ids: { usdc: string; ngn: string }) {
  return {
    id: quote.id,
    expires_at: quote.expiresAt.toISOString(),
    ...priceBody(quote, ids),
    sell_asset: ids.usdc,
    buy_asset: ids.ngn,
    payline_bank: {
      code: quote.bankCode,
      name: quote.bankName,
      account_number: maskAccount(quote.accountNumber),
      account_name: quote.accountName,
    },
    payline_rates: {
      executed_rate: formatUnits(quote.executedRate, 7, 7),
      reference_rate: formatUnits(quote.referenceRate, 7, 7),
      reference_date: quote.referenceDate,
      reference_source: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
      reference_sha256: quote.referenceSha256,
      gap_bps: quote.gapBps,
      spread_bps: quote.spreadBps,
      fee_bps: quote.feeBps,
      // The market rate the contract checks this quote against (docs/ORACLE.md).
      oracle_rate: quote.oracleRate === null ? null : formatUnits(quote.oracleRate, 7, 7),
    },
  };
}

/**
 * A firm SEP-38 quote that is not yet tied to a bank account (SEP-6 and SEP-31 name it later).
 * Plain SEP-38 only, so any wallet can read it; the CBN comparison is on the transaction (`payline.rates`).
 */
export function unboundQuoteBody(quote: Sep38QuoteRow, ids: { usdc: string; ngn: string }) {
  return {
    id: quote.id,
    expires_at: quote.expiresAt.toISOString(),
    ...priceBody(quote, ids),
    sell_asset: ids.usdc,
    buy_asset: ids.ngn,
  };
}
