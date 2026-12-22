import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { AgreedNairaPrice, NairaPrice } from "@payline/stellar";
import { checkAgainstRegistry, readConfig } from "../src/config.js";
import { RatePublisher } from "../src/publisher.js";

const FEED = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";
const REGISTRY = "CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6";

describe("the feed service's settings", () => {
  const secret = Keypair.random().secret();
  const base = { RATE_FEED_SECRET: secret, RATE_FEED_CONTRACT_ID: FEED };

  it("needs its key and feed, and defaults to every 30 minutes within 150 bps", () => {
    expect(readConfig(base)).toMatchObject({ contractId: FEED, intervalMs: 1_800_000, maxSourceGapBps: 150 });
    expect(readConfig({ ...base, PAYLINE_CONTRACT_ID: REGISTRY }).registryId).toBe(REGISTRY);
    expect(() => readConfig({ RATE_FEED_CONTRACT_ID: FEED })).toThrow(/RATE_FEED_SECRET is not set/);
    expect(() => readConfig({ RATE_FEED_SECRET: secret })).toThrow(/RATE_FEED_CONTRACT_ID is not set/);
    expect(() => readConfig({ ...base, RATE_FEED_SECRET: "nope" })).toThrow(/not a Stellar secret/);
    expect(() => readConfig({ ...base, RATE_FEED_CONTRACT_ID: "nope" })).toThrow(/contract address/);
    expect(() => readConfig({ ...base, RATE_FEED_MAX_SOURCE_GAP_BPS: "900" })).toThrow(/from 10 to 400/);
  });

  it("refuses to share a key with the anchor, settler, treasury or other roles", () => {
    expect(() => readConfig({ ...base, ANCHOR_SECRET: secret })).toThrow(/its own key, not ANCHOR_SECRET/);
    expect(() => readConfig({ ...base, TREASURY_SECRET: secret })).toThrow(/its own key, not TREASURY_SECRET/);
  });

  it("refuses a feed the registry does not read, or a registry key as publisher", () => {
    const config = readConfig(base);
    const me = config.publisher.publicKey();
    const other = Keypair.random().publicKey();
    const reads = (contract: string) => ({ anchor: other, settler: other, admin: other, rate_guard: { ngn: { contract } } });
    expect(() => checkAgainstRegistry(config, reads(FEED))).not.toThrow();
    expect(() => checkAgainstRegistry(config, reads(REGISTRY))).toThrow(/not the naira feed the registry reads/);
    expect(() => checkAgainstRegistry(config, { ...reads(FEED), anchor: me })).toThrow(/registry's own keys/);
    expect(() => checkAgainstRegistry(config, { anchor: other, settler: other, rate_guard: null })).toThrow(/no rate guard/);
  });
});

describe("publishing the naira price", () => {
  const one = (observedAt: number, nairaPerUsd: bigint): NairaPrice => ({ usdPerNaira: 71_800_000_000n, nairaPerUsd, observedAt });
  const price = (observedAt: number): AgreedNairaPrice => ({
    ...one(observedAt, 13_927_576_601n),
    sources: { coingecko: one(observedAt, 13_920_000_000n), coinbase: one(observedAt, 13_935_000_000n) },
    gapBps: 10,
  });

  it("publishes once per interval, only prices newer than the last, and survives a failed round", async () => {
    let now = 1_000_000_000;
    let observed = 999_000;
    let failure: string | null = null;
    const sent: { observedAt: number; nowSeconds: number }[] = [];
    const logs: string[] = [];
    const publisher = new RatePublisher({
      publisher: Keypair.random(),
      contractId: FEED,
      intervalMs: 600_000,
      maxSourceGapBps: 150,
      now: () => now,
      log: (m) => logs.push(m),
      fetchPrice: () => (failure ? Promise.reject(new Error(failure)) : Promise.resolve(price(observed))),
      publish: (p, nowSeconds) => {
        sent.push({ observedAt: p.observedAt, nowSeconds });
        return Promise.resolve("ab".repeat(32));
      },
    });
    await publisher.tick();
    expect(sent).toEqual([{ observedAt: 999_000, nowSeconds: 1_000_000 }]);
    expect(logs.at(-1)).toMatch(/1392\.76 NGN per USD published .*CoinGecko 1392\.00, Coinbase 1393\.50, 10 bps apart/);
    now += 60_000;
    observed += 60;
    await publisher.tick();
    expect(sent).toHaveLength(1);

    now += 600_000;
    await publisher.tick();
    expect(sent).toHaveLength(2);
    // The market has not moved since: nothing to send.
    now += 600_000;
    await publisher.tick();
    expect(sent).toHaveLength(2);

    now += 600_000;
    observed += 60;
    failure = "sources disagree: CoinGecko 1400.00 and Coinbase 1450.00 NGN per USD are 357 bps apart (limit 150)";
    await publisher.tick();
    expect(sent).toHaveLength(2);
    expect(logs.at(-1)).toMatch(/not published: sources disagree/);
  });
});
