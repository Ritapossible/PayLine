import { describe, expect, it } from "vitest";
import { FR, hash2 } from "../src/poseidon.js";
import { HOLDER_DOMAIN, LEAF_VERSION, bankFields, gapField, holderOf, payoutSecret, publicSignals, receiptLeaf, rootFromPath, satisfies, sourceField, zeros, type LeafReceipt } from "../src/receipt.js";

describe("poseidon", () => {
  it("matches circomlib's known answer", () => {
    expect(hash2(1n, 2n)).toBe(0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189an);
  });

  it("matches the contract's empty-tree table", () => {
    const z = zeros();
    expect(z[1]).toBe(0x2098f5fb9e239eab3ceac3f27b81e481dc3124d55ffed523a839ee8446b64864n);
    expect(z[16]).toBe(0x2a7c7c9b6ce5880b9f6f228d72bf6a575a526f29c66ecceef8b753d38bba7323n);
  });

  it("refuses values outside the field", () => {
    expect(() => hash2(FR, 1n)).toThrow();
    expect(() => hash2(-1n, 1n)).toThrow();
  });
});

const receipt: LeafReceipt = {
  source: { kind: "payout", payoutId: 7n },
  bankRef: "07".repeat(32),
  grossUsdc: 1_000_000_000n,
  ngnOut: 15_802_500n,
  executedRate: 15_802_500_000n,
  referenceRate: 16_000_000_000n,
  referenceDate: 20_261_215,
  gapBps: 123,
  feeUsdc: 5_000_000n,
  ledger: 42,
};

describe("receipt layout", () => {
  it("uses the contract's constants and packing", () => {
    expect(LEAF_VERSION).toBe(0x7061796c696e652d726563656970742d7631n);
    expect(HOLDER_DOMAIN).toBe(0x7061796c696e652d686f6c646572n);
    expect(sourceField({ kind: "payroll", runId: 42n, payeeId: 3 })).toBe((42n << 64n) + 3n);
    expect(sourceField({ kind: "payout", payoutId: 9n })).toBe((1n << 128n) + (9n << 64n));
    expect(bankFields(null)).toEqual([0n, 0n]);
    expect(bankFields("ff".repeat(16) + "01".repeat(16))).toEqual([2n ** 128n - 1n, 0x01010101010101010101010101010101n]);
    expect(gapField(-50)).toBe(2n ** 31n - 50n);
  });

  it("puts a leaf's path back to its root", () => {
    const z = zeros();
    const leaf = receiptLeaf(receipt, holderOf(5n));
    const siblings = z.slice(0, 16);
    expect(rootFromPath(leaf, 0, siblings)).not.toBe(z[16]);
    // A leaf at index 1 with an empty left neighbour.
    const other = rootFromPath(leaf, 1, siblings);
    expect(other).not.toBe(rootFromPath(leaf, 0, siblings));
  });

  it("hashes a receipt exactly as the contract does", () => {
    // Same receipt and holder as leaf_matches_the_typescript_vector in contracts/payline_registry/src/test_zk.rs.
    expect(receiptLeaf(receipt, holderOf(5n))).toBe(0x1eafef97a7794b1fe844e25e0ba451a3d9fd5d26e1e98c1712716d18884b9858n);
  });

  it("orders the public signals as the circuit declares them", () => {
    const bounds = { rateMin: 1n, rateMax: 2n, referenceDate: 20_261_215, maxGapBps: 150, maxFeeUsdc: 3n, ngnMin: 4n, ngnMax: 5n, context: 6n };
    expect(publicSignals(9n, 8n, bounds)).toEqual([9n, 8n, 1n, 2n, 20_261_215n, 2n ** 31n + 150n, 3n, 4n, 5n, 6n]);
  });

  it("checks bounds the way the circuit does", () => {
    const bounds = { rateMin: 15_000_000_000n, rateMax: 16_000_000_000n, referenceDate: 20_261_215, maxGapBps: 150, maxFeeUsdc: 5_000_000n, ngnMin: 10_000_000n, ngnMax: 20_000_000n, context: 1n };
    expect(satisfies(receipt, bounds)).toBe(true);
    expect(satisfies(receipt, { ...bounds, maxGapBps: 100 })).toBe(false);
    expect(satisfies(receipt, { ...bounds, referenceDate: 20_261_216 })).toBe(false);
  });

  it("derives a payout's secret from the server key alone", () => {
    const key = "k".repeat(32);
    expect(payoutSecret(key, 7n)).toBe(payoutSecret(key, 7n));
    expect(payoutSecret(key, 7n)).not.toBe(payoutSecret(key, 8n));
    expect(payoutSecret(key, 7n) < FR).toBe(true);
    expect(() => payoutSecret("short", 7n)).toThrow();
  });
});
