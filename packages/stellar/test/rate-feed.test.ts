import { describe, expect, it } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { COINGECKO_URL, RateSourceError, fetchNairaPrice, rateGuard, oracleAsset } from "../src/index.js";

const reply = (body: unknown, status = 200): typeof fetch =>
  ((url: string) => {
    expect(url).toBe(COINGECKO_URL);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as unknown as typeof fetch;

describe("the naira market price", () => {
  it("turns CoinGecko's USDC price into US dollars per naira with 14 decimals", async () => {
    const price = await fetchNairaPrice(reply({ "usd-coin": { ngn: 1392.74, usd: 0.999724, last_updated_at: 1797849654 } }));
    // 0.999724 / 1392.74 = 0.000717810...
    expect(price.usdPerNaira).toBe(71_781_093_384n);
    expect(price.nairaPerUsd).toBe(13_931_245_023n);
    expect(price.observedAt).toBe(1797849654);
  });

  it("refuses a broken or implausible answer instead of publishing it", async () => {
    await expect(fetchNairaPrice(reply({}, 429))).rejects.toThrow(RateSourceError);
    await expect(fetchNairaPrice(reply({ "usd-coin": { usd: 1 } }))).rejects.toThrow(/missing/);
    await expect(fetchNairaPrice(reply({ "usd-coin": { ngn: 1.4, usd: 1, last_updated_at: 1 } }))).rejects.toThrow(/implausible/);
    await expect(fetchNairaPrice(reply({ "usd-coin": { ngn: 1400, usd: 2, last_updated_at: 1 } }))).rejects.toThrow(/implausible/);
    const down = (() => Promise.reject(new Error("ECONNRESET"))) as unknown as typeof fetch;
    await expect(fetchNairaPrice(down)).rejects.toThrow(/unreachable/);
  });
});

describe("the registry's rate guard argument", () => {
  it("encodes feeds as SEP-40 assets, fields in key order", () => {
    const value = scValToNative(
      rateGuard({
        ngn: { contract: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP", asset: "NGN", maxAge: 3600 },
        usdc: { contract: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63", asset: "USDC", maxAge: 1800 },
        maxReferenceDriftBps: 500,
        maxExecutedGapBps: 500,
      }),
    ) as Record<string, unknown>;
    expect(Object.keys(value)).toEqual(["max_executed_gap_bps", "max_reference_drift_bps", "ngn", "usdc"]);
    expect(value["usdc"]).toEqual({ asset: ["Other", "USDC"], contract: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63", max_age: 1800n });
    expect(scValToNative(oracleAsset("NGN"))).toEqual(["Other", "NGN"]);
  });
});
