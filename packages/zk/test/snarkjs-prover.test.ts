// The real prover against the committed circuit files: slow (a few seconds), so one proof is shared.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { verificationKeyRust } from "../src/encode.js";
import { hash2 } from "../src/poseidon.js";
import { holderOf, receiptLeaf, TREE_DEPTH, zeros, type ClaimBounds, type LeafReceipt } from "../src/receipt.js";
import { provePrivateReceipt, ProofInputError, type MerklePath } from "../src/prover.js";
import { SnarkjsProver } from "../src/snarkjs-prover.js";

const contract = resolve(import.meta.dirname, "../../../contracts/payline_registry/src");
const bytesOf = (rust: string) => [...rust.matchAll(/0x([0-9a-f]{2})\b/g)].map((m) => m[1]);

// The receipt the contract tests prove (scripts/fixture.ts).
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
  ledger: 0,
};
const bounds: ClaimBounds = {
  rateMin: 15_000_000_000n,
  rateMax: 16_000_000_000n,
  referenceDate: 20_261_215,
  maxGapBps: 150,
  maxFeeUsdc: 5_000_000n,
  ngnMin: 15_000_000n,
  ngnMax: 16_000_000n,
  context: 42n,
};
const leaf = receiptLeaf(receipt, holderOf(5n));
const siblings = zeros().slice(0, TREE_DEPTH);
const path: MerklePath = { index: 0, leaf, siblings, root: siblings.reduce((acc, z) => hash2(acc, z), leaf) };

describe("SnarkjsProver", () => {
  const prover = new SnarkjsProver();
  let proved: Awaited<ReturnType<typeof provePrivateReceipt>>;
  beforeAll(async () => {
    proved = await provePrivateReceipt(prover, receipt, 5n, path, bounds);
  }, 60_000);

  it("proves the receipt the contract tests verify, for the same root and tag", () => {
    const fixture = readFileSync(resolve(contract, "zk_fixture.rs"), "utf8");
    const hexConst = (name: string) => BigInt(`0x${new RegExp(`${name}: &str = "([0-9a-f]{64})"`).exec(fixture)?.[1] ?? "0"}`);
    expect(proved.root).toBe(hexConst("ROOT"));
    expect(proved.receiptTag).toBe(hexConst("RECEIPT_TAG"));
    expect([proved.proof.a.length, proved.proof.b.length, proved.proof.c.length]).toEqual([64, 128, 64]);
  });

  it("uses the verification key the contract holds", () => {
    const onChain = bytesOf(readFileSync(resolve(contract, "zk_vk.rs"), "utf8"));
    expect(onChain.length).toBeGreaterThan(0);
    expect(bytesOf(verificationKeyRust(prover.verificationKey, ""))).toEqual(onChain);
  });

  it("will not prove a claim the receipt does not meet", async () => {
    await expect(provePrivateReceipt(prover, receipt, 5n, path, { ...bounds, maxGapBps: 100 })).rejects.toThrow(ProofInputError);
    await expect(provePrivateReceipt(prover, receipt, 6n, path, bounds)).rejects.toThrow(ProofInputError);
  });
});
