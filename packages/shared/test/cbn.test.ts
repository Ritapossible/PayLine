import { describe, expect, it } from "vitest";
import { ReferenceRateError, fetchCbnUsdRate, pickUsdRate } from "../src/cbn.js";

const BODY = JSON.stringify([
  { currency: "US DOLLAR", ratedate: "2026-12-14", centralrate: "1397.0317" },
  { currency: "US DOLLAR", ratedate: "2026-12-11", centralrate: "1395.9937" },
  { currency: "CFA", ratedate: "2026-12-14", centralrate: "2.2981" },
  { currency: "US DOLLAR", ratedate: "garbage", centralrate: "1" },
]);

describe("pickUsdRate", () => {
  it("takes the latest US dollar central rate on or before the date", () => {
    const r = pickUsdRate(BODY, "2026-12-15");
    expect(r.rate).toBe(13_970_317_000n);
    expect(r.rateDate).toBe("2026-12-14");
    expect(r.rateDateNumber).toBe(20261214);
    expect(r.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("falls back to the previous publication", () => {
    expect(pickUsdRate(BODY, "2026-12-13").rateDate).toBe("2026-12-11");
  });

  it("fails loudly instead of inventing a rate", () => {
    expect(() => pickUsdRate(BODY, "2026-12-01")).toThrow(ReferenceRateError);
    expect(() => pickUsdRate("<html>", "2026-12-15")).toThrow(ReferenceRateError);
    expect(() => pickUsdRate("{}", "2026-12-15")).toThrow(ReferenceRateError);
    expect(() => pickUsdRate(BODY, "15/12/2026")).toThrow(ReferenceRateError);
  });
});

describe("fetchCbnUsdRate", () => {
  it("records the source and rejects HTTP errors", async () => {
    const ok = (async () => new Response(BODY)) as typeof fetch;
    const r = await fetchCbnUsdRate("2026-12-15", ok);
    expect(r.sourceUrl).toBe("https://www.cbn.gov.ng/api/GetAllExchangeRates");
    const down = (async () => new Response("", { status: 503 })) as typeof fetch;
    await expect(fetchCbnUsdRate("2026-12-15", down)).rejects.toThrow(ReferenceRateError);
  });

  it("gives up on a feed that never answers", async () => {
    const hung = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    await expect(fetchCbnUsdRate("2026-12-15", hung, 20)).rejects.toThrow(/did not answer within 0.02s/);
    const refused = (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    await expect(fetchCbnUsdRate("2026-12-15", refused)).rejects.toThrow(/unreachable: fetch failed/);
  });
});
