// Ranges for a private-receipt proof. Wide enough not to point at one receipt,
// tight enough to be useful ("paid ₦40,000 to ₦50,000"). Integer math only.
import type { ProofHex } from "./judge/zk-check";
import type { ReceiptClaim } from "./judge/evidence";

export interface ProofRanges {
  rate_min: string;
  rate_max: string;
  max_gap_bps: string;
  max_fee_usdc: string;
  amount_ngn_min: string;
  amount_ngn_max: string;
  context: string;
}

export interface ReceiptFigures {
  readonly amount_ngn: string;
  readonly executed_rate: string;
  readonly gap_bps: number;
  readonly fee_usdc: string;
}

/** "1234.5600000" with `decimals` places -> integer units. */
function units(value: string, decimals: number): bigint {
  const [whole = "0", frac = ""] = value.split(".");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
function decimal(u: bigint, decimals: number): string {
  const s = u.toString().padStart(decimals + 1, "0");
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
}
/** Rounds down to a step, and the step above it. */
function band(u: bigint, step: bigint): [bigint, bigint] {
  const low = (u / step) * step;
  return [low, low + step];
}

/** Naira in steps of ₦10,000 (₦1,000 under ₦10,000), the rate in steps of ₦10, the gap and fee rounded up. */
export function defaultRanges(r: ReceiptFigures, context: string): ProofRanges {
  const kobo = units(r.amount_ngn, 2);
  const [ngnMin, ngnMax] = band(kobo, kobo < 1_000_000n ? 100_000n : 1_000_000n);
  const [rateMin, rateMax] = band(units(r.executed_rate, 7), 10n * 10n ** 7n);
  const gap = Math.ceil(r.gap_bps / 50) * 50;
  const fee = units(r.fee_usdc, 7);
  const feeCeil = ((fee + 10n ** 7n - 1n) / 10n ** 7n) * 10n ** 7n;
  return {
    amount_ngn_min: decimal(ngnMin, 2),
    amount_ngn_max: decimal(ngnMax, 2),
    rate_min: decimal(rateMin, 7),
    rate_max: decimal(rateMax, 7),
    max_gap_bps: String(gap < r.gap_bps ? r.gap_bps : gap),
    max_fee_usdc: decimal(feeCeil === 0n ? 10n ** 7n : feeCeil, 7),
    context,
  };
}

/** A fresh checker context (248 bits, always below the BN254 modulus): a proof made for one checker can't be reused with another. */
export function newContext(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  return `0x${[...random(31)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export interface PrivateProof {
  contract_id: string;
  call: string;
  proof: ProofHex;
  claim: ReceiptClaim;
  units: string;
}

/** The claim with the naira floor raised by one kobo: the contract must refuse it. */
export function tampered(claim: ReceiptClaim): ReceiptClaim {
  return { ...claim, ngn_min: (BigInt(claim.ngn_min) + 1n).toString() };
}
