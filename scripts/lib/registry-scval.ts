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
  ngnOut: bigint;
  quoteId: string;
}

export function payrollLeg(l: PayrollLeg): xdr.ScVal {
  return xdr.ScVal.scvMap([
    entry("expected_bank_ref", xdr.ScVal.scvBytes(l.expectedBankRef)),
    entry("expected_naira_bps", u32(l.expectedNairaBps)),
    entry("gross_usdc", i128(l.grossUsdc)),
    entry("ngn_out", i128(l.ngnOut)),
    entry("payee_id", u32(l.payeeId)),
    entry("quote_id", xdr.ScVal.scvString(l.quoteId)),
  ]);
}

export function payrollSource(runId: bigint, payeeId: number): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Payroll"), u64(runId), u32(payeeId)]);
}

export const scv = { address, u32, u64, i128 };
