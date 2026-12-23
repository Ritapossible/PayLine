/**
 * The live "try to cheat" check on /judge: asks the payline_registry contract
 * on Stellar testnet to verify the private-receipt proof from 21 Dec, as made
 * and with one thing changed. It is a simulation through Soroban RPC, the way
 * anyone would check a proof with only the contract id: nothing is signed or
 * submitted, and no key is involved.
 */
import { Account, BASE_FEE, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { PRIVATE_RECEIPT, REGISTRY, type ReceiptClaim } from "./evidence";

export const RPC_URL = "https://soroban-testnet.stellar.org";

export const TAMPERS = ["none", "ngn_min", "context", "rate_max"] as const;
export type Tamper = (typeof TAMPERS)[number];

export const TAMPER_TEXT: Record<Tamper, string> = {
  none: "The proof exactly as the API made it",
  ngn_min: "The naira floor raised by one kobo",
  context: "The proof replayed for another checker",
  rate_max: "A better rate claimed: the rate ceiling raised by 0.0000001",
};

export const isTamper = (v: string | null): v is Tamper => v !== null && (TAMPERS as readonly string[]).includes(v);

/** The claim with one field changed, or unchanged for "none". */
export function tamperedClaim(tamper: Tamper): ReceiptClaim {
  const c: ReceiptClaim = { ...PRIVATE_RECEIPT.claim };
  switch (tamper) {
    case "none":
      return c;
    case "ngn_min":
      return { ...c, ngn_min: (BigInt(c.ngn_min) + 1n).toString() };
    case "context":
      // Another checker's context: still below the BN254 field modulus.
      return { ...c, context: `0x${(BigInt(c.context) + 1n).toString(16).padStart(64, "0")}` };
    case "rate_max":
      return { ...c, rate_max: (BigInt(c.rate_max) + 1n).toString() };
  }
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
/** A Soroban struct: a map with its keys in sorted order. */
function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] as xdr.ScVal })),
  );
}
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const u256 = (hex: string) => nativeToScVal(BigInt(hex), { type: "u256" });
const i128 = (v: string) => nativeToScVal(BigInt(v), { type: "i128" });

export interface ProofHex {
  readonly a: string;
  readonly b: string;
  readonly c: string;
}

export function proofArg(p: ProofHex = PRIVATE_RECEIPT.proof): xdr.ScVal {
  return struct({ a: bytes(p.a), b: bytes(p.b), c: bytes(p.c) });
}

export function claimArg(c: ReceiptClaim): xdr.ScVal {
  return struct({
    root: u256(c.root),
    rate_min: i128(c.rate_min),
    rate_max: i128(c.rate_max),
    reference_date: nativeToScVal(c.reference_date, { type: "u32" }),
    max_gap_bps: nativeToScVal(c.max_gap_bps, { type: "i32" }),
    max_fee_usdc: i128(c.max_fee_usdc),
    ngn_min: i128(c.ngn_min),
    ngn_max: i128(c.ngn_max),
    context: u256(c.context),
    receipt_tag: u256(c.receipt_tag),
  });
}

export interface ZkCheckResult {
  readonly tamper: Tamper;
  readonly description: string;
  readonly verified: boolean;
  readonly contractId: string;
  readonly checkedAt: string;
  readonly latestLedger: number;
}

/**
 * Simulates verify_receipt_proof(proof, claim) on any registry contract on
 * testnet: true or false from the contract itself. Nothing is signed or sent.
 */
export async function verifyOnChain(contractId: string, proof: ProofHex, claim: ReceiptClaim, server = new rpc.Server(RPC_URL)): Promise<{ verified: boolean; latestLedger: number }> {
  const source = new Account(REGISTRY.treasury, "0");
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contractId).call("verify_receipt_proof", proofArg(proof), claimArg(claim)))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${sim.error}`);
  const value = sim.result?.retval;
  if (value === undefined) throw new Error("the contract returned nothing");
  const verified = scValToNative(value);
  if (typeof verified !== "boolean") throw new Error("the contract did not return true or false");
  return { verified, latestLedger: sim.latestLedger };
}

/** Simulates verify_receipt_proof on testnet. Throws if the RPC cannot answer. */
export async function checkOnChain(tamper: Tamper, server = new rpc.Server(RPC_URL)): Promise<ZkCheckResult> {
  // A simulation needs a source account but never its key; the treasury's public address will do.
  const source = new Account(REGISTRY.treasury, "0");
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(PRIVATE_RECEIPT.contractId).call("verify_receipt_proof", proofArg(), claimArg(tamperedClaim(tamper))))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${sim.error}`);
  const value = sim.result?.retval;
  if (value === undefined) throw new Error("the contract returned nothing");
  const verified = scValToNative(value);
  if (typeof verified !== "boolean") throw new Error("the contract did not return true or false");
  return { tamper, description: TAMPER_TEXT[tamper], verified, contractId: PRIVATE_RECEIPT.contractId, checkedAt: new Date().toISOString(), latestLedger: sim.latestLedger };
}
