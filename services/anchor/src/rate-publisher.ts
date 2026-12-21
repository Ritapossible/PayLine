/**
 * Publishes the naira's market price to Payline's SEP-40 feed every interval.
 * The registry reads it, next to Reflector's USDC price, to check every naira
 * rate (docs/ORACLE.md). A failed round is logged and tried again next tick;
 * if prices stop, the contract refuses naira legs once the last one is too old.
 */
import type { Keypair } from "@stellar/stellar-sdk";
import { fetchNairaPrice, publishNairaPrice, type NairaPrice } from "@payline/stellar";

export interface RatePublisherOptions {
  readonly publisher: Keypair;
  readonly contractId: string;
  readonly intervalMs: number;
  readonly log?: (message: string) => void;
  readonly fetchPrice?: () => Promise<NairaPrice>;
  readonly publish?: (price: NairaPrice, nowSeconds: number) => Promise<string>;
  readonly now?: () => number;
}

export class RatePublisher {
  readonly #o: RatePublisherOptions;
  #lastAttempt = Number.NEGATIVE_INFINITY;
  #lastObserved = 0;

  constructor(options: RatePublisherOptions) {
    this.#o = options;
  }

  /** Publishes when the interval has passed and the market price is newer than the last one sent. */
  async tick(): Promise<void> {
    const now = this.#o.now?.() ?? Date.now();
    if (now - this.#lastAttempt < this.#o.intervalMs) return;
    this.#lastAttempt = now;
    try {
      const price = await (this.#o.fetchPrice ?? (() => fetchNairaPrice()))();
      // The feed only takes strictly newer prices; CoinGecko may not have moved yet.
      if (price.observedAt <= this.#lastObserved) return;
      const publish = this.#o.publish ?? ((p, s) => publishNairaPrice(this.#o.publisher, this.#o.contractId, p, s));
      const tx = await publish(price, Math.floor(now / 1000));
      this.#lastObserved = price.observedAt;
      this.#o.log?.(`naira price ${price.nairaPerUsd} (7 decimals, NGN per USD) published in ${tx}`);
    } catch (error) {
      this.#o.log?.(`naira price not published: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
