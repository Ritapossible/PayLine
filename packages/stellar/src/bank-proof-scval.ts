/** ScVal encoders for payline_bank_proof (contracts/payline_bank_proof). Struct fields go in sorted key order. */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";

const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });

function fixedHex(value: string, bytes: number, what: string): Buffer {
  const hex = value.startsWith("0x") ? value.slice(2) : value;
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length !== bytes * 2) throw new Error(`${what} must be ${bytes} bytes of hex`);
  return Buffer.from(hex, "hex");
}

/** The signed claim `prove_transfer` checks; hex fields may carry a 0x prefix. */
export interface TransferClaimArg {
  readonly code: string;
  readonly description: string;
  readonly accepted: { readonly amount: string; readonly status: string; readonly transferId: string };
  readonly providerHash: string;
  readonly owner: string;
  readonly timestampS: number;
  readonly epoch: number;
  readonly signature: string;
}

export function transferClaim(c: TransferClaimArg): xdr.ScVal {
  if (!Number.isSafeInteger(c.timestampS) || c.timestampS < 0) throw new Error("timestampS must be a whole number of seconds");
  if (!Number.isInteger(c.epoch) || c.epoch < 0 || c.epoch > 0xffff_ffff) throw new Error("epoch must be a u32");
  return xdr.ScVal.scvMap([
    entry(
      "accepted",
      xdr.ScVal.scvMap([
        entry("amount", xdr.ScVal.scvString(c.accepted.amount)),
        entry("status", xdr.ScVal.scvString(c.accepted.status)),
        entry("transfer_id", xdr.ScVal.scvString(c.accepted.transferId)),
      ]),
    ),
    entry("code", xdr.ScVal.scvString(c.code)),
    entry("description", xdr.ScVal.scvString(c.description)),
    entry("epoch", nativeToScVal(c.epoch, { type: "u32" })),
    entry("owner", xdr.ScVal.scvBytes(fixedHex(c.owner, 20, "owner"))),
    entry("provider_hash", xdr.ScVal.scvBytes(fixedHex(c.providerHash, 32, "providerHash"))),
    entry("signature", xdr.ScVal.scvBytes(fixedHex(c.signature, 65, "signature"))),
    entry("timestamp_s", nativeToScVal(BigInt(c.timestampS), { type: "u64" })),
  ]);
}

/** Constructor arguments: the registry, the accepted attestor addresses (0x + 40 hex) and the proved endpoint. */
export function bankProofConstructorArgs(registry: xdr.ScVal, attestors: readonly string[], endpoint: string): xdr.ScVal[] {
  return [
    registry,
    xdr.ScVal.scvVec(attestors.map((a) => xdr.ScVal.scvBytes(fixedHex(a, 20, "attestor")))),
    xdr.ScVal.scvString(endpoint),
  ];
}

/** payline_bank_proof error codes (contracts/payline_bank_proof/src/lib.rs). */
export const BankProofError = {
  InvalidConfig: 1,
  ReceiptNotFound: 2,
  NoNairaLeg: 3,
  InvalidClaim: 4,
  AmountMismatch: 5,
  BadSignature: 6,
  ProofExists: 7,
  ClaimFromFuture: 8,
  ReceiptRefunded: 9,
  TransferFailed: 10,
  TransferMismatch: 11,
} as const;
