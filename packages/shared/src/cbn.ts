import { createHash } from "node:crypto";
import { RATE_DECIMALS } from "./rate.js";
import { parseUnits } from "./money.js";

/** The CBN's public exchange-rate feed (all currencies, all dates). */
export const CBN_RATES_URL = "https://www.cbn.gov.ng/api/GetAllExchangeRates";

export interface ReferenceRate {
  /** Naira per US dollar, 7-decimal fixed point (the CBN central rate). */
  readonly rate: bigint;
  /** The CBN's rate date, YYYY-MM-DD. */
  readonly rateDate: string;
  /** The same date as the contract stores it: YYYYMMDD. */
  readonly rateDateNumber: number;
  readonly sourceUrl: string;
  /** SHA-256 of the exact response body, so anyone can compare what we read. */
  readonly sourceSha256: string;
  readonly fetchedAt: string;
}

export class ReferenceRateError extends Error {
  override readonly name = "ReferenceRateError";
}

interface CbnRow {
  currency?: unknown;
  ratedate?: unknown;
  centralrate?: unknown;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Picks the latest US dollar central rate published on or before `onOrBefore`
 * (weekends and holidays fall back to the previous publication).
 */
export function pickUsdRate(body: string, onOrBefore: string): Omit<ReferenceRate, "sourceUrl" | "fetchedAt"> {
  if (!ISO_DATE.test(onOrBefore)) throw new ReferenceRateError(`bad date ${onOrBefore}`);
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    throw new ReferenceRateError("CBN response is not JSON");
  }
  if (!Array.isArray(rows)) throw new ReferenceRateError("CBN response is not a list");

  let best: { date: string; rate: string } | null = null;
  for (const row of rows as CbnRow[]) {
    if (row?.currency !== "US DOLLAR") continue;
    const { ratedate, centralrate } = row;
    if (typeof ratedate !== "string" || !ISO_DATE.test(ratedate) || typeof centralrate !== "string") continue;
    if (ratedate > onOrBefore) continue;
    if (!best || ratedate > best.date) best = { date: ratedate, rate: centralrate };
  }
  if (!best) throw new ReferenceRateError(`no CBN US dollar rate on or before ${onOrBefore}`);

  const rate = parseUnits(best.rate, RATE_DECIMALS);
  if (rate <= 0n) throw new ReferenceRateError(`CBN rate ${best.rate} is not positive`);
  return {
    rate,
    rateDate: best.date,
    rateDateNumber: Number(best.date.replaceAll("-", "")),
    sourceSha256: createHash("sha256").update(body).digest("hex"),
  };
}

/** Fetches the CBN feed and returns the reference rate for `onOrBefore` (default: today, UTC). */
export async function fetchCbnUsdRate(
  onOrBefore: string = new Date().toISOString().slice(0, 10),
  fetchImpl: typeof fetch = fetch,
): Promise<ReferenceRate> {
  const response = await fetchImpl(CBN_RATES_URL, { headers: { accept: "application/json" } });
  if (!response.ok) throw new ReferenceRateError(`CBN feed answered HTTP ${response.status}`);
  const body = await response.text();
  return { ...pickUsdRate(body, onOrBefore), sourceUrl: CBN_RATES_URL, fetchedAt: new Date().toISOString() };
}
