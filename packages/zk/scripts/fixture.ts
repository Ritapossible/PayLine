// Makes the real proof the contract tests check (contracts/payline_registry/src/zk_fixture.rs).
// Run after trusted-setup: pnpm -F @payline/zk fixture
// The receipt is the one test_zk.rs's paid_payout(7) writes, committed alone with secret 5.
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hash2 } from "../src/poseidon.js";
import { holderOf, receiptLeaf, TREE_DEPTH, zeros, type ClaimBounds, type LeafReceipt } from "../src/receipt.js";
import { provePrivateReceipt } from "../src/prover.js";
import { SnarkjsProver } from "../src/snarkjs-prover.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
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
const secret = 5n;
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
const leaf = receiptLeaf(receipt, holderOf(secret));
const z = zeros();
let root = leaf;
for (let i = 0; i < TREE_DEPTH; i++) root = hash2(root, z[i] ?? 0n);

const out = await provePrivateReceipt(new SnarkjsProver(), receipt, secret, { index: 0, leaf, siblings: z.slice(0, TREE_DEPTH), root }, bounds);
const bytes = (b: Buffer) => b.toString("hex").match(/.{2}/g)?.map((x) => `0x${x}`).join(", ") ?? "";
const hex32 = (v: bigint) => v.toString(16).padStart(64, "0");
writeFileSync(
  resolve(ROOT, "contracts/payline_registry/src/zk_fixture.rs"),
  [
    "//! A real proof for the contract tests, made by `pnpm -F @payline/zk fixture` with the",
    "//! committed verification key. Regenerate it whenever zk_vk.rs changes.",
    "",
    `pub const ROOT: &str = "${hex32(out.root)}";`,
    `pub const RECEIPT_TAG: &str = "${hex32(out.receiptTag)}";`,
    `pub const PROOF_A: [u8; 64] = [${bytes(out.proof.a)}];`,
    `pub const PROOF_B: [u8; 128] = [${bytes(out.proof.b)}];`,
    `pub const PROOF_C: [u8; 64] = [${bytes(out.proof.c)}];`,
    "",
  ].join("\n"),
);
console.log(`root 0x${hex32(out.root)}, tag 0x${hex32(out.receiptTag)}`);
process.exit(0);
