// A payout's receipt with its on-chain proof: our record, the same receipt
// read live from the contract, and which fields agree. Anyone can repeat the
// read: it is the contract's public `receipt(Payout(id))` function.
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits } from "@payline/shared";
import { receiptBody } from "./bodies.js";
import { ChainUnavailable, payoutIdOf, type ChainReceipt, type ReceiptReader } from "./chain-receipts.js";
import type { Payout, Quote } from "./payouts.js";

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);
const rate = (units: bigint) => formatUnits(units, 7, 7);

/** Payouts that never settle have no receipt, so there is nothing to read. */
const NEVER_RECEIPTED = new Set(["awaiting_funds", "expired"]);

export type ProofState = "verified" | "mismatch" | "not_written" | "unavailable";

/** Which of our fields the contract's receipt must equal. The bank account is an HMAC on-chain, so it is not compared. */
export function compare(q: Quote, c: ChainReceipt): string[] {
  const checks: [string, boolean][] = [
    ["amount_ngn", c.ngnOut === q.amountKobo],
    ["pay_usdc", c.nairaLegUsdc === q.payUsdc],
    ["fee_usdc", c.feeUsdc === q.feeUsdc],
    ["executed_rate", c.executedRate === q.executedRate],
    ["reference_rate", c.referenceRate === q.referenceRate],
    ["reference_date", c.referenceDate === Number(q.referenceDate.replaceAll("-", ""))],
    ["gap_bps", c.gapBps === q.gapBps],
    ["quote_id", c.quoteId === q.anchorQuoteId],
  ];
  return checks.filter(([, ok]) => !ok).map(([field]) => field);
}

function chainBody(c: ChainReceipt) {
  const d = String(c.referenceDate);
  return {
    amount_ngn: ngn(c.ngnOut),
    pay_usdc: usdc(c.nairaLegUsdc),
    fee_usdc: usdc(c.feeUsdc),
    executed_rate: rate(c.executedRate),
    reference_rate: rate(c.referenceRate),
    reference_date: d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d,
    gap_bps: c.gapBps,
    oracle_rate: c.oracleRate === null ? null : rate(c.oracleRate),
    status: c.status,
    bank_reference: c.bankReference,
    refund_tx: c.refundTx,
    ledger: c.ledger,
  };
}

export interface ProofOptions {
  readonly reader: ReceiptReader;
  readonly contractId: string;
  readonly now?: () => Date;
  /** Hide all but the first letter of each word of the account holder's name. */
  readonly maskName?: boolean;
  /** A shared link: the account name masked and the payer's reference left out. */
  readonly publicView?: boolean;
}

/** The receipt body plus `on_chain`. A slow or failing RPC never hides the receipt: the proof says `unavailable`. */
export async function receiptWithProof(p: Payout, q: Quote, o: ProofOptions) {
  const body = receiptBody(p, q, o.contractId, { ...(o.maskName ? { maskName: true } : {}), ...(o.publicView ? { publicView: true } : {}) });
  const payoutId = payoutIdOf(p.depositAddress);
  const base = {
    contract_id: o.contractId,
    payout_id: payoutId === null ? null : payoutId.toString(),
    call: payoutId === null ? null : `receipt(Payout(${payoutId.toString()}))`,
    checked_at: (o.now?.() ?? new Date()).toISOString(),
  };
  const proof = (state: ProofState, extra: { receipt?: ReturnType<typeof chainBody> | null; mismatches?: string[]; message?: string } = {}) => ({
    ...base,
    state,
    receipt: extra.receipt ?? null,
    mismatches: extra.mismatches ?? [],
    ...(extra.message ? { message: extra.message } : {}),
  });

  if (payoutId === null) return { ...body, on_chain: proof("unavailable", { message: "this payout has no on-chain id" }) };
  if (NEVER_RECEIPTED.has(p.status)) return { ...body, on_chain: proof("not_written", { message: "no USDC settled, so no receipt was written" }) };
  let chain: ChainReceipt | null;
  try {
    chain = await o.reader.payoutReceipt(payoutId);
  } catch (error) {
    if (error instanceof ChainUnavailable) return { ...body, on_chain: proof("unavailable", { message: "Stellar RPC could not be read just now; try again shortly" }) };
    throw error;
  }
  if (!chain) return { ...body, on_chain: proof("not_written", { message: "the settler has not written this receipt yet" }) };
  const mismatches = compare(q, chain);
  return { ...body, on_chain: proof(mismatches.length ? "mismatch" : "verified", { receipt: chainBody(chain), mismatches }) };
}
