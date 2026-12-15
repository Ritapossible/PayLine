import { describe, expect, it } from "vitest";
import { executedRate, nairaForUsdc, parseNgn, parseUnits } from "@payline/shared";
import { PricingError, priceNairaPayout } from "../src/pricing.js";

const cbn = parseUnits("1397.0317", 7); // CBN central rate, 14 Dec 2026

describe("priceNairaPayout", () => {
  it("prices ₦50,000 with a 1% spread and a 0.5% fee", () => {
    const price = priceNairaPayout({ amountKobo: parseNgn("50000"), referenceRate: cbn, spreadBps: 100, feeBps: 50 });
    // offered = 1397.0317 * 0.99 = 1383.061383 (floored to 7 dp)
    expect(price.offeredRate).toBe(13_830_613_830n);
    // 50000 / 1383.061383 = 36.1516854 USDC, rounded up to 7 dp
    expect(price.payUsdc).toBe(361_516_854n); // checked with Python Decimal
    expect(price.feeUsdc).toBe(1_807_585n); // ceil(0.5%)
    expect(price.totalUsdc).toBe(price.payUsdc + price.feeUsdc);
    expect(price.gapBps).toBe(100);
  });

  it("never leaves the payee short of the quoted naira", () => {
    for (const ngn of ["100", "137.45", "999.99", "50000", "123456.78", "5000000"]) {
      for (const spreadBps of [0, 1, 37, 100, 250]) {
        const amountKobo = parseNgn(ngn);
        const price = priceNairaPayout({ amountKobo, referenceRate: cbn, spreadBps, feeBps: 50 });
        expect(nairaForUsdc(price.payUsdc, price.offeredRate)).toBeGreaterThanOrEqual(amountKobo);
        expect(nairaForUsdc(price.payUsdc - 1n, price.offeredRate)).toBeLessThan(amountKobo);
      }
    }
  });

  it("reports the executed rate the way the contract recomputes it", () => {
    const price = priceNairaPayout({ amountKobo: parseNgn("137.45"), referenceRate: cbn, spreadBps: 100, feeBps: 50 });
    expect(price.executedRate).toBe(executedRate(price.payUsdc, price.amountKobo));
    expect(price.executedRate).toBeLessThanOrEqual(price.offeredRate);
  });

  it("keeps the fee out of the rate", () => {
    const noFee = priceNairaPayout({ amountKobo: parseNgn("50000"), referenceRate: cbn, spreadBps: 100, feeBps: 0 });
    const withFee = priceNairaPayout({ amountKobo: parseNgn("50000"), referenceRate: cbn, spreadBps: 100, feeBps: 50 });
    expect(withFee.executedRate).toBe(noFee.executedRate);
    expect(withFee.payUsdc).toBe(noFee.payUsdc);
    expect(noFee.feeUsdc).toBe(0n);
  });

  it("refuses amounts and inputs outside the limits", () => {
    const base = { referenceRate: cbn, spreadBps: 100, feeBps: 50 };
    expect(() => priceNairaPayout({ ...base, amountKobo: parseNgn("99.99") })).toThrow(PricingError);
    expect(() => priceNairaPayout({ ...base, amountKobo: parseNgn("5000000.01") })).toThrow(PricingError);
    expect(() => priceNairaPayout({ ...base, amountKobo: parseNgn("500"), referenceRate: 0n })).toThrow(PricingError);
    expect(() => priceNairaPayout({ ...base, amountKobo: parseNgn("500"), spreadBps: 10_000 })).toThrow(PricingError);
    expect(() => priceNairaPayout({ ...base, amountKobo: parseNgn("500"), spreadBps: 1.5 })).toThrow();
  });
});
