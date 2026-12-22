import { describe, expect, it } from "vitest";
import { paymentRefusal } from "./pay";

describe("paymentRefusal", () => {
  it("says plainly why Stellar refused a payout payment", () => {
    expect(paymentRefusal({ transaction: "tx_failed", operations: ["op_underfunded"] })).toMatch(/doesn't hold enough USDC/);
    expect(paymentRefusal({ transaction: "tx_failed", operations: ["op_src_no_trust"] })).toMatch(/USDC trustline/);
    expect(paymentRefusal({ transaction: "tx_insufficient_balance" })).toMatch(/XLM for the network fee/);
    expect(paymentRefusal({ transaction: "tx_bad_seq" })).toMatch(/Try again/);
    expect(paymentRefusal({ transaction: "tx_failed", operations: ["op_no_destination"] })).toBe("Stellar refused the payment (op_no_destination). Nothing was sent.");
    expect(paymentRefusal(undefined)).toMatch(/unknown reason/);
  });
});
