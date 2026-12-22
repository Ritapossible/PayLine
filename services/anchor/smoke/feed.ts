/**
 * For the smoke runs only: the naira price must be fresh for naira legs, and
 * on a server the feed service (services/feed) publishes it. In development
 * the single .env holds RATE_FEED_SECRET too, so the smoke run publishes the
 * same two-source price itself, at most every ten minutes. Without the key it
 * does nothing and relies on a running feed service.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { fetchAgreedNairaPrice, publishNairaPrice } from "@payline/stellar";

export function smokeFeed(log: (message: string) => void): { tick(): Promise<void> } {
  const secret = process.env["RATE_FEED_SECRET"]?.trim();
  const feedId = process.env["RATE_FEED_CONTRACT_ID"]?.trim();
  if (!secret || !feedId) return { tick: () => Promise.resolve() };
  const publisher = Keypair.fromSecret(secret);
  let last = Number.NEGATIVE_INFINITY;
  return {
    async tick() {
      if (Date.now() - last < 600_000) return;
      last = Date.now();
      try {
        const price = await fetchAgreedNairaPrice();
        log(`naira price published in ${await publishNairaPrice(publisher, feedId, price, Math.floor(Date.now() / 1000))}`);
      } catch (error) {
        // Most often the feed already holds this price (it only takes newer ones).
        log(`naira price not published: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
