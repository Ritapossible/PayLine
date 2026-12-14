import { describe, expect, it } from "vitest";
import { MoneyError, parseNgn, parseUsdc } from "../src/money.js";
import { describeGap, executedRate, gapBps, nairaForUsdc, usdcForNaira } from "../src/rate.js";
import { splitGross } from "../src/split.js";

const rate = (s: string) => parseUsdc(s); // rates share the 7-decimal fixed point

describe("splitGross", () => {
  it("splits by basis points and always sums to the gross amount", () => {
    expect(splitGross(parseUsdc("1000"), 7000)).toEqual({
      nairaLegUsdc: parseUsdc("700"),
      usdcLeg: parseUsdc("300"),
    });
    for (const [gross, bps] of [[1n, 3333], [10n, 3333], [9_999_999n, 1], [123_456_789n, 9999]] as const) {
      const { nairaLegUsdc, usdcLeg } = splitGross(gross, bps);
      expect(nairaLegUsdc + usdcLeg).toBe(gross);
      expect(nairaLegUsdc).toBeGreaterThanOrEqual(0n);
    }
  });

  it("sends rounding dust to the USDC leg", () => {
    expect(splitGross(10n, 3333)).toEqual({ nairaLegUsdc: 3n, usdcLeg: 7n });
  });

  it("handles all-naira and all-USDC splits", () => {
    expect(splitGross(500n, 10_000)).toEqual({ nairaLegUsdc: 500n, usdcLeg: 0n });
    expect(splitGross(500n, 0)).toEqual({ nairaLegUsdc: 0n, usdcLeg: 500n });
  });

  it("rejects invalid splits", () => {
    expect(() => splitGross(-1n, 5000)).toThrow(MoneyError);
    expect(() => splitGross(1n, 10_001)).toThrow(MoneyError);
  });
});

describe("rates", () => {
  it("computes the executed rate from a quote", () => {
    expect(executedRate(parseUsdc("1000"), parseNgn("1580250"))).toBe(rate("1580.25"));
  });

  it("converts both ways consistently", () => {
    const r = rate("1580.25");
    expect(usdcForNaira(parseNgn("1580250"), r)).toBe(parseUsdc("1000"));
    expect(nairaForUsdc(parseUsdc("1000"), r)).toBe(parseNgn("1580250"));
  });

  it("rounds USDC needed up so the payee is never short", () => {
    const r = rate("1580.25");
    const ngn = parseNgn("100.01");
    const usdc = usdcForNaira(ngn, r);
    expect(nairaForUsdc(usdc, r)).toBeGreaterThanOrEqual(ngn);
    expect(nairaForUsdc(usdc - 1n, r)).toBeLessThan(ngn);
  });

  it("measures the gap against the reference rate", () => {
    expect(gapBps(rate("1600"), rate("1580.25"))).toBe(123); // 123.4375 bps
    expect(gapBps(rate("1600"), rate("1600"))).toBe(0);
    expect(gapBps(rate("1600"), rate("1608"))).toBe(-50);
    expect(gapBps(rate("1600"), rate("1599.92"))).toBe(1); // 0.5 bp rounds away from zero
  });

  it("describes the gap in plain words", () => {
    expect(describeGap(80)).toBe("You received 0.80% fewer naira than the CBN rate.");
    expect(describeGap(-12)).toBe("You received 0.12% more naira than the CBN rate.");
    expect(describeGap(0)).toBe("You received the CBN rate exactly.");
  });

  it("rejects impossible inputs", () => {
    expect(() => executedRate(0n, 1n)).toThrow(MoneyError);
    expect(() => gapBps(0n, 1n)).toThrow(MoneyError);
    expect(() => usdcForNaira(1n, 0n)).toThrow(MoneyError);
  });
});
