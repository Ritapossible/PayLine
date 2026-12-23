import { describe, expect, it } from "vitest";
import { defaultRanges, newContext, tampered } from "./private-proof";

describe("ranges for a private-receipt proof", () => {
  it("rounds to bands that contain the receipt without naming it", () => {
    const r = defaultRanges({ amount_ngn: "45250.50", executed_rate: "1383.4567890", gap_bps: 112, fee_usdc: "0.1637000" }, "0x01");
    expect(r).toEqual({
      amount_ngn_min: "40000.00",
      amount_ngn_max: "50000.00",
      rate_min: "1380.0000000",
      rate_max: "1390.0000000",
      max_gap_bps: "150",
      max_fee_usdc: "1.0000000",
      context: "0x01",
    });
  });

  it("uses ₦1,000 steps for small payouts and keeps an exact boundary inside the band", () => {
    const r = defaultRanges({ amount_ngn: "1000.00", executed_rate: "1390.0000000", gap_bps: -20, fee_usdc: "2.0000000" }, "0x01");
    expect([r.amount_ngn_min, r.amount_ngn_max]).toEqual(["1000.00", "2000.00"]);
    expect([r.rate_min, r.rate_max]).toEqual(["1390.0000000", "1400.0000000"]);
    expect(r.max_gap_bps).toBe("0");
    expect(r.max_fee_usdc).toBe("2.0000000");
  });

  it("makes a context below the BN254 modulus and changes one claim field when tampering", () => {
    const c = newContext(() => new Uint8Array(31).fill(255));
    expect(c).toBe(`0x${"ff".repeat(31)}`);
    const claim = { root: "0x1", rate_min: "1", rate_max: "2", reference_date: 20261221, max_gap_bps: 1, max_fee_usdc: "1", ngn_min: "100", ngn_max: "200", context: "0x1", receipt_tag: "0x2" };
    expect(tampered(claim)).toEqual({ ...claim, ngn_min: "101" });
  });
});
