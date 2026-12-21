import { describe, expect, it } from "vitest";
import { parseUnits, type ReferenceRate } from "@payline/shared";
import { cachedRate } from "../src/runtime.js";

const rate = (n: string): ReferenceRate => ({
  rate: parseUnits(n, 7),
  rateDate: "2026-12-14",
  rateDateNumber: 20261214,
  sourceUrl: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
  sourceSha256: "ab".repeat(32),
  fetchedAt: "2026-12-15T09:00:00Z",
});

describe("cachedRate", () => {
  it("shares one fetch, keeps the last good rate while the feed is down, and only within its age limit", async () => {
    let now = 0;
    let calls = 0;
    let next: () => Promise<ReferenceRate> = () => Promise.resolve(rate("1400"));
    const get = cachedRate(
      () => {
        calls++;
        return next();
      },
      600_000,
      3_600_000,
      () => now,
    );
    const [a, b] = await Promise.all([get(), get()]);
    expect(a.rate).toBe(b.rate);
    expect(calls).toBe(1);

    // The feed goes down after the rate is due for a refresh: callers keep the last good one at once.
    now = 700_000;
    next = () => Promise.reject(new Error("CBN feed did not answer within 15s"));
    expect((await get()).rate).toBe(parseUnits("1400", 7));
    await Promise.resolve();
    expect(calls).toBe(2);

    // A refresh that works replaces it.
    next = () => Promise.resolve(rate("1410"));
    expect((await get()).rate).toBe(parseUnits("1400", 7)); // still the old one while the refresh runs
    await new Promise((r) => setTimeout(r, 0));
    expect((await get()).rate).toBe(parseUnits("1410", 7));

    // Too old to use: the caller waits for the fetch and gets its error.
    now += 3_600_001;
    next = () => Promise.reject(new Error("down"));
    await expect(get()).rejects.toThrow("down");
  });
});
