import { describe, expect, it } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { RegistryError, payoutRecord, payoutSource, registryErrorCode } from "../src/registry-scval.js";

describe("payoutRecord", () => {
  const record = {
    payoutId: 1002n,
    bankRef: Buffer.alloc(32, 1),
    usdcPaid: 10_845_506n,
    ngnOut: 150_000n,
    referenceRate: 13_970_317_000n,
    referenceDate: 20261214,
    feeUsdc: 54_228n,
    quoteId: "qt_01M9WX4Y3B67QP1DKS0JJF57G0",
    depositTx: Buffer.alloc(32, 2),
  };

  it("encodes every field with keys in the sorted order Soroban requires", () => {
    // Decoding keeps the encoded order, so the object's keys show it.
    const keys = Object.keys(scValToNative(payoutRecord(record)) as Record<string, unknown>);
    expect(keys).toEqual([...keys].sort());
    expect(keys).toEqual([
      "bank_ref",
      "deposit_tx",
      "fee_usdc",
      "ngn_out",
      "payout_id",
      "quote_id",
      "reference_date",
      "reference_rate",
      "usdc_paid",
    ]);
    const native = scValToNative(payoutRecord(record)) as Record<string, unknown>;
    expect(native["usdc_paid"]).toBe(10_845_506n);
    expect(native["payout_id"]).toBe(1002n);
    expect(native["reference_date"]).toBe(20261214);
  });

  it("refuses hashes that are not 32 bytes", () => {
    expect(() => payoutRecord({ ...record, depositTx: Buffer.alloc(31) })).toThrow("deposit_tx");
    expect(() => payoutRecord({ ...record, bankRef: Buffer.alloc(33) })).toThrow("bank_ref");
  });
});

describe("payoutSource", () => {
  it("encodes ReceiptSource::Payout(id)", () => {
    expect(scValToNative(payoutSource(7n))).toEqual(["Payout", 7n]);
  });
});

describe("registryErrorCode", () => {
  it("reads the contract error number from a simulation message", () => {
    const message = "HostError: Error(Contract, #12)\n\nEvent log (newest first): ...";
    expect(registryErrorCode(message)).toBe(RegistryError.PayoutExists);
    expect(registryErrorCode("HostError: Error(Auth, InvalidAction)")).toBeNull();
  });
});
