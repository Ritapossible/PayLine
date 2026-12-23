/** ScVal encoders for payline_registry's contract types (struct fields in sorted key order). */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
const address = (a: string) => Address.fromString(a).toScVal();
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

export const PayeeKind = { Human: 0, Agent: 1 } as const;

export function payeeKind(kind: keyof typeof PayeeKind): xdr.ScVal {
  return u32(PayeeKind[kind]);
}

export function optionAddress(a: string | null): xdr.ScVal {
  return a === null ? xdr.ScVal.scvVoid() : address(a);
}

export interface Destination {
  nairaBps: number;
  usdcWallet: string;
  bankRef: Buffer;
}

export function destination(d: Destination): xdr.ScVal {
  return xdr.ScVal.scvMap([
    entry("bank_ref", xdr.ScVal.scvBytes(d.bankRef)),
    entry("naira_bps", u32(d.nairaBps)),
    entry("usdc_wallet", address(d.usdcWallet)),
  ]);
}

export interface PayrollLeg {
  payeeId: number;
  grossUsdc: bigint;
  expectedNairaBps: number;
  expectedBankRef: Buffer;
  /** The payee's USDC wallet as previewed; the contract stops the run if it changed since. */
  expectedUsdcWallet: string;
  ngnOut: bigint;
  quoteId: string;
}

export function payrollLeg(l: PayrollLeg): xdr.ScVal {
  return xdr.ScVal.scvMap([
    entry("expected_bank_ref", xdr.ScVal.scvBytes(l.expectedBankRef)),
    entry("expected_naira_bps", u32(l.expectedNairaBps)),
    entry("expected_usdc_wallet", address(l.expectedUsdcWallet)),
    entry("gross_usdc", i128(l.grossUsdc)),
    entry("ngn_out", i128(l.ngnOut)),
    entry("payee_id", u32(l.payeeId)),
    entry("quote_id", xdr.ScVal.scvString(l.quoteId)),
  ]);
}

export function payrollSource(runId: bigint, payeeId: number): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Payroll"), u64(runId), u32(payeeId)]);
}

const string = (v: string) => xdr.ScVal.scvString(v);
const bytes = (b: Buffer) => xdr.ScVal.scvBytes(b);

export const scv = { address, u32, u64, i128, string, bytes };

export interface PayoutRecord {
  payoutId: bigint;
  bankRef: Buffer;
  usdcPaid: bigint;
  ngnOut: bigint;
  referenceRate: bigint;
  referenceDate: number;
  feeUsdc: bigint;
  quoteId: string;
  /** 32-byte hash of the Stellar transaction that delivered the USDC. */
  depositTx: Buffer;
}

export function payoutRecord(r: PayoutRecord): xdr.ScVal {
  if (r.bankRef.length !== 32) throw new Error("bank_ref must be 32 bytes");
  if (r.depositTx.length !== 32) throw new Error("deposit_tx must be 32 bytes");
  return xdr.ScVal.scvMap([
    entry("bank_ref", xdr.ScVal.scvBytes(r.bankRef)),
    entry("deposit_tx", xdr.ScVal.scvBytes(r.depositTx)),
    entry("fee_usdc", i128(r.feeUsdc)),
    entry("ngn_out", i128(r.ngnOut)),
    entry("payout_id", u64(r.payoutId)),
    entry("quote_id", xdr.ScVal.scvString(r.quoteId)),
    entry("reference_date", u32(r.referenceDate)),
    entry("reference_rate", i128(r.referenceRate)),
    entry("usdc_paid", i128(r.usdcPaid)),
  ]);
}

/** SEP-40 asset: `Other(code)` for an asset named by its code, as Reflector's feeds use. */
export function oracleAsset(code: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(code)]);
}

export interface OracleFeed {
  contract: string;
  /** Asset code whose US dollar price the feed gives, for example "NGN" or "USDC". */
  asset: string;
  /** Seconds a price stays usable. */
  maxAge: number;
}

export interface RateGuard {
  ngn: OracleFeed;
  usdc: OracleFeed;
  maxReferenceDriftBps: number;
  maxExecutedGapBps: number;
}

function oracleFeed(f: OracleFeed): xdr.ScVal {
  return xdr.ScVal.scvMap([
    entry("asset", oracleAsset(f.asset)),
    entry("contract", address(f.contract)),
    entry("max_age", u64(BigInt(f.maxAge))),
  ]);
}

/** The registry's `RateGuard` constructor argument. */
export function rateGuard(g: RateGuard): xdr.ScVal {
  return xdr.ScVal.scvMap([
    entry("max_executed_gap_bps", u32(g.maxExecutedGapBps)),
    entry("max_reference_drift_bps", u32(g.maxReferenceDriftBps)),
    entry("ngn", oracleFeed(g.ngn)),
    entry("usdc", oracleFeed(g.usdc)),
  ]);
}

export function payoutSource(payoutId: bigint): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Payout"), u64(payoutId)]);
}

/** payline_registry error codes (contracts/payline_registry/src/types.rs). */
export const RegistryError = {
  InvalidBps: 1,
  InvalidAmount: 2,
  PayeeNotFound: 3,
  PayeeInactive: 4,
  PayeeNotAccepted: 5,
  AlreadyAccepted: 6,
  DestinationChanged: 7,
  TooManyLegs: 8,
  EmptyRun: 9,
  DuplicatePayee: 10,
  RunExists: 11,
  PayoutExists: 12,
  ReceiptNotFound: 13,
  ReceiptFinal: 14,
  InvalidRate: 15,
  MissingQuote: 16,
  Overflow: 17,
  InvalidPayee: 18,
  InsufficientBalance: 19,
  ReceiptNotPaid: 20,
  AlreadyCommitted: 21,
  TreeFull: 22,
  InvalidField: 23,
  OracleUnavailable: 24,
  OracleStale: 25,
  ReferenceOffOracle: 26,
  RateOffOracle: 27,
  OracleFromFuture: 28,
  MissingDeposit: 29,
  BankProofMissing: 30,
  BankProofAlreadySet: 31,
  BankProofWrongRegistry: 32,
  PayeeNotRemoved: 33,
  InvalidDate: 34,
  NotEmployer: 35,
} as const;

/** The rate guard's refusals: the payment itself was fine, the price check was not. */
export const ORACLE_ERRORS: readonly number[] = [
  RegistryError.OracleUnavailable,
  RegistryError.OracleStale,
  RegistryError.ReferenceOffOracle,
  RegistryError.RateOffOracle,
  RegistryError.OracleFromFuture,
];

/** Reads the contract error code out of a failed simulation message ("Error(Contract, #12)"). */
export function registryErrorCode(message: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** ReceiptStatus as the contract stores it (a u32 enum). */
export const ReceiptStatus = { Settled: 0, Paid: 1, Refunded: 2 } as const;
