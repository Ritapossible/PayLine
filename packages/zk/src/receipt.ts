// The private-receipt leaf, holder and claim, laid out exactly as
// contracts/payline_registry/src/zk.rs and circuits/payline_receipt.circom.
import { createHmac, randomBytes } from "node:crypto";
import { FR, hash2, isField } from "./poseidon.js";

/** "payline-receipt-v1" as a number. */
export const LEAF_VERSION = BigInt("0x" + Buffer.from("payline-receipt-v1").toString("hex"));
/** "payline-holder" as a number. */
export const HOLDER_DOMAIN = BigInt("0x" + Buffer.from("payline-holder").toString("hex"));
export const TREE_DEPTH = 16;
/** Added to gap_bps (an i32) so it is a non-negative field element. */
export const GAP_OFFSET = 2n ** 31n;
const U64_MAX = 2n ** 64n - 1n;

export type ReceiptSource = { readonly kind: "payroll"; readonly runId: bigint; readonly payeeId: number } | { readonly kind: "payout"; readonly payoutId: bigint };

/** A receipt's fields as the contract stores them (only those the leaf uses). */
export interface LeafReceipt {
  readonly source: ReceiptSource;
  /** 64 hex characters, or null when the receipt has no bank leg. */
  readonly bankRef: string | null;
  readonly grossUsdc: bigint;
  readonly ngnOut: bigint;
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  /** YYYYMMDD */
  readonly referenceDate: number;
  readonly gapBps: number;
  readonly feeUsdc: bigint;
  readonly ledger: number;
}

export function sourceField(s: ReceiptSource): bigint {
  return s.kind === "payroll" ? (s.runId << 64n) + BigInt(s.payeeId) : (1n << 128n) + (s.payoutId << 64n);
}

export function bankFields(bankRef: string | null): [bigint, bigint] {
  if (bankRef === null) return [0n, 0n];
  if (!/^[0-9a-f]{64}$/i.test(bankRef)) throw new Error("bank_ref must be 64 hex characters");
  return [BigInt("0x" + bankRef.slice(0, 32)), BigInt("0x" + bankRef.slice(32))];
}

export const gapField = (gapBps: number) => BigInt(gapBps) + GAP_OFFSET;

/** The leaf fields in hashing order, the holder last. */
export function leafFields(r: LeafReceipt, holder: bigint): bigint[] {
  const [bankHi, bankLo] = bankFields(r.bankRef);
  return [
    sourceField(r.source),
    bankHi,
    bankLo,
    r.grossUsdc,
    r.ngnOut,
    r.executedRate,
    r.referenceRate,
    BigInt(r.referenceDate),
    gapField(r.gapBps),
    r.feeUsdc,
    BigInt(r.ledger),
    holder,
  ];
}

export function receiptLeaf(r: LeafReceipt, holder: bigint): bigint {
  return leafFields(r, holder).reduce((h, f) => hash2(h, f), LEAF_VERSION);
}

/** Poseidon(secret, "payline-holder"): what goes on-chain in place of the secret. */
export function holderOf(secret: bigint): bigint {
  return hash2(secret, HOLDER_DOMAIN);
}

/** Poseidon(leaf, secret): the proof's public receipt tag. */
export function receiptTag(leaf: bigint, secret: bigint): bigint {
  return hash2(leaf, secret);
}

/** A fresh random secret for a payee who keeps their own. */
export function newSecret(): bigint {
  return BigInt("0x" + randomBytes(31).toString("hex"));
}

/**
 * A secret Payline derives for a single payout from a server key, so it is
 * never stored: HMAC-SHA256(key, "payline-proof:payout:<id>") reduced into the field.
 */
export function payoutSecret(key: string, payoutId: bigint): bigint {
  if (Buffer.byteLength(key) < 32) throw new Error("PROOF_SECRET must be at least 32 bytes");
  const digest = createHmac("sha256", key).update(`payline-proof:payout:${payoutId}`).digest("hex");
  const s = BigInt("0x" + digest) % FR;
  return s === 0n ? 1n : s;
}

/** What a proof claims. The contract's `ReceiptClaim` without root and tag. */
export interface ClaimBounds {
  readonly rateMin: bigint;
  readonly rateMax: bigint;
  readonly referenceDate: number;
  readonly maxGapBps: number;
  readonly maxFeeUsdc: bigint;
  readonly ngnMin: bigint;
  readonly ngnMax: bigint;
  /** Chosen by the checker, for example a hash of their request. */
  readonly context: bigint;
}

export function checkBounds(c: ClaimBounds): void {
  for (const [name, v] of Object.entries({ rateMin: c.rateMin, rateMax: c.rateMax, maxFeeUsdc: c.maxFeeUsdc, ngnMin: c.ngnMin, ngnMax: c.ngnMax })) {
    if (v < 0n || v > U64_MAX) throw new Error(`${name} must be between 0 and 2^64 - 1`);
  }
  if (!Number.isInteger(c.maxGapBps) || c.maxGapBps < -(2 ** 31) || c.maxGapBps >= 2 ** 31) throw new Error("maxGapBps must be an i32");
  if (!Number.isInteger(c.referenceDate) || c.referenceDate < 0 || c.referenceDate > 0xffffffff) throw new Error("referenceDate must be YYYYMMDD");
  if (!isField(c.context)) throw new Error("context must be a field element");
}

/** Whether a receipt satisfies the bounds; a proof can only be made when it does. */
export function satisfies(r: LeafReceipt, c: ClaimBounds): boolean {
  return (
    r.executedRate >= c.rateMin &&
    r.executedRate <= c.rateMax &&
    r.referenceDate === c.referenceDate &&
    r.gapBps <= c.maxGapBps &&
    r.feeUsdc <= c.maxFeeUsdc &&
    r.ngnOut >= c.ngnMin &&
    r.ngnOut <= c.ngnMax
  );
}

/** Public signals in the circuit's order: receipt_tag, root, then the public inputs as declared. */
export function publicSignals(tag: bigint, root: bigint, c: ClaimBounds): bigint[] {
  return [tag, root, c.rateMin, c.rateMax, BigInt(c.referenceDate), gapField(c.maxGapBps), c.maxFeeUsdc, c.ngnMin, c.ngnMax, c.context];
}

/** Recomputes a root from a leaf, its index and its siblings (bottom first). */
export function rootFromPath(leaf: bigint, index: number, siblings: readonly bigint[]): bigint {
  let h = leaf;
  let i = index;
  for (const s of siblings) {
    h = i % 2 === 0 ? hash2(h, s) : hash2(s, h);
    i = Math.floor(i / 2);
  }
  return h;
}

/** The empty subtree's hash at each level, 0 .. TREE_DEPTH. */
export function zeros(): bigint[] {
  const out = [0n];
  for (let i = 0; i < TREE_DEPTH; i++) {
    const last = out[out.length - 1] ?? 0n;
    out.push(hash2(last, last));
  }
  return out;
}
