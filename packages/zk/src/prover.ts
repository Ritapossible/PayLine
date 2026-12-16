// Turns a committed receipt, its secret and its Merkle path into the circuit's
// input, and a proof into what the contract's `verify_receipt_proof` takes.
// The proving itself sits behind `Prover`, so callers and tests do not depend
// on a particular proving library.
import { contractProof, type ContractProof, type SnarkjsProof } from "./encode.js";
import { bankFields, checkBounds, gapField, holderOf, publicSignals, receiptLeaf, receiptTag, rootFromPath, satisfies, sourceField, TREE_DEPTH, type ClaimBounds, type LeafReceipt } from "./receipt.js";

/** Signal name -> decimal value(s), as circom's witness calculator reads them. */
export type CircuitInput = Record<string, string | string[]>;

export interface Prover {
  prove(input: CircuitInput): Promise<{ proof: SnarkjsProof; publicSignals: string[] }>;
}

export interface MerklePath {
  readonly index: number;
  readonly leaf: bigint;
  /** Bottom first, TREE_DEPTH of them. */
  readonly siblings: readonly bigint[];
  readonly root: bigint;
}

export class ProofInputError extends Error {
  override readonly name = "ProofInputError";
}

/** Everything the circuit needs. Throws ProofInputError when the receipt cannot satisfy the claim. */
export function circuitInput(receipt: LeafReceipt, secret: bigint, path: MerklePath, bounds: ClaimBounds): CircuitInput {
  checkBounds(bounds);
  if (path.siblings.length !== TREE_DEPTH) throw new ProofInputError(`path must have ${TREE_DEPTH} siblings`);
  const leaf = receiptLeaf(receipt, holderOf(secret));
  if (leaf !== path.leaf) throw new ProofInputError("this secret does not match the committed receipt");
  if (rootFromPath(leaf, path.index, path.siblings) !== path.root) throw new ProofInputError("the Merkle path does not reach the root");
  if (!satisfies(receipt, bounds)) throw new ProofInputError("the receipt is outside the claimed bounds");
  const [bankHi, bankLo] = bankFields(receipt.bankRef);
  const s = (v: bigint | number) => v.toString();
  return {
    root: s(path.root),
    rate_min: s(bounds.rateMin),
    rate_max: s(bounds.rateMax),
    reference_date: s(bounds.referenceDate),
    max_gap: s(gapField(bounds.maxGapBps)),
    max_fee_usdc: s(bounds.maxFeeUsdc),
    ngn_min: s(bounds.ngnMin),
    ngn_max: s(bounds.ngnMax),
    context: s(bounds.context),
    source: s(sourceField(receipt.source)),
    bank_hi: s(bankHi),
    bank_lo: s(bankLo),
    gross_usdc: s(receipt.grossUsdc),
    ngn_out: s(receipt.ngnOut),
    executed_rate: s(receipt.executedRate),
    reference_rate: s(receipt.referenceRate),
    gap: s(gapField(receipt.gapBps)),
    fee_usdc: s(receipt.feeUsdc),
    ledger: s(receipt.ledger),
    secret: s(secret),
    path_elements: path.siblings.map(s),
    path_indices: Array.from({ length: TREE_DEPTH }, (_, i) => s((path.index >> i) & 1)),
  };
}

export interface PrivateReceiptProof {
  readonly proof: ContractProof;
  readonly root: bigint;
  readonly receiptTag: bigint;
  readonly bounds: ClaimBounds;
  readonly publicSignals: readonly bigint[];
}

/** Proves, then checks the public signals are exactly the claim the contract will rebuild. */
export async function provePrivateReceipt(prover: Prover, receipt: LeafReceipt, secret: bigint, path: MerklePath, bounds: ClaimBounds): Promise<PrivateReceiptProof> {
  const input = circuitInput(receipt, secret, path, bounds);
  const out = await prover.prove(input);
  const tag = receiptTag(path.leaf, secret);
  const expected = publicSignals(tag, path.root, bounds);
  const got = out.publicSignals.map((v) => BigInt(v));
  if (got.length !== expected.length || got.some((v, i) => v !== expected[i])) throw new Error("prover returned public signals that do not match the claim");
  return { proof: contractProof(out.proof), root: path.root, receiptTag: tag, bounds, publicSignals: got };
}
