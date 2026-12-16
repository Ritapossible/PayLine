// A private-receipt proof for one of the organization's payouts: a zero-knowledge
// proof that a paid receipt in the contract's tree has a rate, date, gap, fee and
// naira amount inside the bounds asked for, without saying which receipt it is,
// who was paid or into which bank account. Anyone can check it with the
// contract's public `verify_receipt_proof`. See docs/private-receipts.md.
import { NGN_DECIMALS, parseUnits, USDC_DECIMALS } from "@payline/shared";
import { isField, payoutSecret, provePrivateReceipt, ProofInputError, type ClaimBounds, type LeafReceipt, type MerklePath, type Prover } from "@payline/zk";
import type { ChainReceipt } from "./chain-receipts.js";
import { ApiError } from "./errors.js";

/** Reads the contract's private-receipt tree. */
export interface ReceiptTreeReader {
  /** The leaf index of a committed payout receipt, or null if it was never committed. */
  payoutCommitment(payoutId: bigint): Promise<number | null>;
  /** The leaf at `index`, its siblings bottom first, and the tree's current root. */
  path(index: number): Promise<MerklePath>;
}

export interface PrivateProofOptions {
  readonly tree: ReceiptTreeReader;
  readonly prover: Prover;
  /** PROOF_SECRET: the key payout secrets are derived from. The anchor commits with the same key. */
  readonly secretKey: string;
  readonly contractId: string;
}

/** The query a caller sends. Amounts are decimal strings, like everywhere else in the API. */
export interface ClaimQuery {
  readonly rate_min?: string;
  readonly rate_max?: string;
  readonly reference_date?: string;
  readonly max_gap_bps?: string;
  readonly max_fee_usdc?: string;
  readonly amount_ngn_min?: string;
  readonly amount_ngn_max?: string;
  readonly context?: string;
}

const DECIMAL7 = /^[0-9]{1,12}(\.[0-9]{1,7})?$/;
const NGN = /^[0-9]{1,15}(\.[0-9]{1,2})?$/;
const CLAIM_PATTERNS: Record<keyof ClaimQuery, RegExp> = {
  rate_min: DECIMAL7,
  rate_max: DECIMAL7,
  reference_date: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
  max_gap_bps: /^-?[0-9]{1,9}$/,
  max_fee_usdc: DECIMAL7,
  amount_ngn_min: NGN,
  amount_ngn_max: NGN,
  context: /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/,
};

/** Checks the query's shape. Run after sign-in, so a stranger learns nothing from a 400. */
export function claimQuery(raw: unknown): ClaimQuery {
  const q = (raw ?? {}) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(q)) {
    const pattern = CLAIM_PATTERNS[name as keyof ClaimQuery];
    if (!pattern) throw new ApiError("invalid_request", `unknown query parameter ${name}`);
    if (typeof value !== "string" || !pattern.test(value)) throw new ApiError("invalid_request", `${name} is not in the expected format`);
    out[name] = value;
  }
  return out as ClaimQuery;
}

/** Turns the query into the contract's units: rates and USDC in 7 decimals, naira in kobo. */
export function claimBounds(q: ClaimQuery, receipt: ChainReceipt): ClaimBounds {
  const need = (v: string | undefined, name: string) => {
    if (v === undefined) throw new ApiError("invalid_claim", `${name} is required`);
    return v;
  };
  const date = q.reference_date === undefined ? receipt.referenceDate : Number(q.reference_date.replaceAll("-", ""));
  const context = q.context === undefined ? 0n : BigInt(q.context);
  if (!isField(context)) throw new ApiError("invalid_claim", "context must be below the BN254 field modulus");
  const bounds: ClaimBounds = {
    rateMin: parseUnits(need(q.rate_min, "rate_min"), 7),
    rateMax: parseUnits(need(q.rate_max, "rate_max"), 7),
    referenceDate: date,
    maxGapBps: Number(need(q.max_gap_bps, "max_gap_bps")),
    maxFeeUsdc: parseUnits(need(q.max_fee_usdc, "max_fee_usdc"), USDC_DECIMALS),
    ngnMin: parseUnits(need(q.amount_ngn_min, "amount_ngn_min"), NGN_DECIMALS),
    ngnMax: parseUnits(need(q.amount_ngn_max, "amount_ngn_max"), NGN_DECIMALS),
    context,
  };
  if (bounds.rateMin > bounds.rateMax) throw new ApiError("invalid_claim", "rate_min is above rate_max");
  if (bounds.ngnMin > bounds.ngnMax) throw new ApiError("invalid_claim", "amount_ngn_min is above amount_ngn_max");
  if (bounds.maxGapBps < -(2 ** 31) || bounds.maxGapBps >= 2 ** 31) throw new ApiError("invalid_claim", "max_gap_bps is out of range");
  return bounds;
}

export const leafReceiptOf = (payoutId: bigint, c: ChainReceipt): LeafReceipt => ({
  source: { kind: "payout", payoutId },
  bankRef: c.bankRef,
  grossUsdc: c.grossUsdc,
  ngnOut: c.ngnOut,
  executedRate: c.executedRate,
  referenceRate: c.referenceRate,
  referenceDate: c.referenceDate,
  gapBps: c.gapBps,
  feeUsdc: c.feeUsdc,
  ledger: c.ledger,
});

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const u256 = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

/** Proves the claim for a paid, committed payout receipt. */
export async function privateReceiptProof(payoutId: bigint, receipt: ChainReceipt, query: ClaimQuery, o: PrivateProofOptions) {
  if (receipt.status !== "paid") throw new ApiError("receipt_not_paid", "only a paid receipt can be proved");
  const bounds = claimBounds(query, receipt);
  const index = await o.tree.payoutCommitment(payoutId);
  if (index === null) throw new ApiError("receipt_not_committed", "this receipt is not in the private-receipt tree yet");
  const path = await o.tree.path(index);
  let proved;
  try {
    proved = await provePrivateReceipt(o.prover, leafReceiptOf(payoutId, receipt), payoutSecret(o.secretKey, payoutId), path, bounds);
  } catch (error) {
    if (error instanceof ProofInputError) throw new ApiError("claim_not_provable", error.message);
    throw error;
  }
  return {
    contract_id: o.contractId,
    call: "verify_receipt_proof",
    proof: { a: hex(proved.proof.a), b: hex(proved.proof.b), c: hex(proved.proof.c) },
    claim: {
      root: u256(proved.root),
      rate_min: bounds.rateMin.toString(),
      rate_max: bounds.rateMax.toString(),
      reference_date: bounds.referenceDate,
      max_gap_bps: bounds.maxGapBps,
      max_fee_usdc: bounds.maxFeeUsdc.toString(),
      ngn_min: bounds.ngnMin.toString(),
      ngn_max: bounds.ngnMax.toString(),
      context: u256(bounds.context),
      receipt_tag: u256(proved.receiptTag),
    },
    units: "rates and USDC in 7-decimal units, naira in kobo, as the contract stores them",
  };
}
