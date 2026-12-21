/**
 * The contract checks every naira rate against two price oracles when it writes
 * the receipt (docs/ORACLE.md). The anchor runs the same check before it offers
 * a quote, a little tighter, so nobody pays into a quote the contract would
 * then refuse. The contract stays the authority; this only avoids refunds.
 */
import { gapBps } from "@payline/shared";
import { QuoteError } from "./quotes.js";

export interface OracleReading {
  /** Naira per USDC, 7 decimals, as the registry's `oracle_rate()` returns it. */
  readonly rate: bigint;
}

export interface RateBands {
  readonly maxReferenceDriftBps: number;
  readonly maxExecutedGapBps: number;
}

export interface OracleCheckOptions {
  /** Reads `oracle_rate()` from the registry. Throws when the contract refuses (stale or missing price). */
  readonly read: () => Promise<OracleReading>;
  /** The registry's own bands, from its config. */
  readonly bands: RateBands;
  /**
   * How much tighter than the contract the anchor is. A quote is checked again on
   * chain minutes later, against a price that may have moved.
   */
  readonly marginBps?: number;
  /** How long one reading is reused. */
  readonly cacheMs?: number;
  readonly now?: () => number;
}

export class OracleCheck {
  readonly #o: OracleCheckOptions;
  #cached: { at: number; value: Promise<OracleReading> } | undefined;

  constructor(options: OracleCheckOptions) {
    const margin = options.marginBps ?? 50;
    if (margin < 0 || margin >= Math.min(options.bands.maxReferenceDriftBps, options.bands.maxExecutedGapBps)) {
      throw new Error("the oracle margin must be smaller than both bands");
    }
    this.#o = options;
  }

  #reading(): Promise<OracleReading> {
    const now = this.#o.now?.() ?? Date.now();
    if (!this.#cached || now - this.#cached.at > (this.#o.cacheMs ?? 60_000)) {
      const value = this.#o.read();
      this.#cached = { at: now, value };
      // A failed read is not reused: the next quote asks again.
      value.catch(() => {
        if (this.#cached?.value === value) this.#cached = undefined;
      });
    }
    return this.#cached.value;
  }

  /** Returns the oracle rate, or refuses the quote with the reason. */
  async check(referenceRate: bigint, executedRate: bigint): Promise<bigint> {
    let oracle: bigint;
    try {
      oracle = (await this.#reading()).rate;
    } catch (error) {
      throw new QuoteError("oracle_unavailable", `the price oracle has no fresh rate, so no quote can be offered now: ${(error as Error).message}`);
    }
    const margin = this.#o.marginBps ?? 50;
    const drift = Math.abs(gapBps(oracle, referenceRate));
    if (drift > this.#o.bands.maxReferenceDriftBps - margin) {
      throw new QuoteError("rate_off_oracle", `the CBN reference rate is ${drift} bps from the market rate; no quote until they agree`);
    }
    const gap = Math.abs(gapBps(oracle, executedRate));
    if (gap > this.#o.bands.maxExecutedGapBps - margin) {
      throw new QuoteError("rate_off_oracle", `this quote's rate is ${gap} bps from the market rate; no quote until they agree`);
    }
    return oracle;
  }
}
