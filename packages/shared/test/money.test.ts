import { describe, expect, it } from "vitest";
import {
  MoneyError,
  ceilDiv,
  feeFor,
  formatNgn,
  formatUnits,
  formatUsdc,
  parseNgn,
  parseUnits,
  parseUsdc,
} from "../src/money.js";

describe("parseUnits", () => {
  it("parses whole and fractional amounts into integer units", () => {
    expect(parseUsdc("1")).toBe(10_000_000n);
    expect(parseUsdc("0.0000001")).toBe(1n);
    expect(parseUsdc("1234.5")).toBe(12_345_000_000n);
    expect(parseNgn("1580250.75")).toBe(158_025_075n);
    expect(parseUnits(" 42 ", 0)).toBe(42n);
  });

  it("refuses more decimals than the asset has instead of rounding", () => {
    expect(() => parseUsdc("0.00000001")).toThrow(MoneyError);
    expect(() => parseNgn("1.005")).toThrow(MoneyError);
  });

  it("refuses negative, empty and malformed input", () => {
    for (const bad of ["-1", "", "1.", ".5", "1e3", "abc", "1,000"]) {
      expect(() => parseUsdc(bad), bad).toThrow(MoneyError);
    }
  });
});

describe("formatUnits", () => {
  it("round-trips with parseUnits", () => {
    for (const s of ["0.00", "1.00", "1234.5678901", "0.0000001"]) {
      expect(formatUsdc(parseUsdc(s))).toBe(s);
    }
  });

  it("keeps the minimum fraction digits and trims the rest", () => {
    expect(formatUsdc(12_345_000_000n)).toBe("1234.50");
    expect(formatNgn(158_025_000n)).toBe("1580250.00");
    expect(formatUnits(5n, 0)).toBe("5");
  });

  it("formats negative amounts", () => {
    expect(formatUsdc(-15_000_000n)).toBe("-1.50");
  });
});

describe("ceilDiv and feeFor", () => {
  it("rounds up", () => {
    expect(ceilDiv(10n, 3n)).toBe(4n);
    expect(ceilDiv(9n, 3n)).toBe(3n);
    expect(ceilDiv(0n, 3n)).toBe(0n);
  });

  it("never under-charges a fee", () => {
    expect(feeFor(parseUsdc("1000"), 50)).toBe(parseUsdc("5"));
    expect(feeFor(1n, 50)).toBe(1n);
    expect(feeFor(0n, 50)).toBe(0n);
  });

  it("rejects invalid basis points", () => {
    expect(() => feeFor(100n, -1)).toThrow(MoneyError);
    expect(() => feeFor(100n, 10_001)).toThrow(MoneyError);
    expect(() => feeFor(100n, 1.5)).toThrow(MoneyError);
  });
});
