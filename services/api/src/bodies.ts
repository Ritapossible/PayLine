// The JSON shapes customers see for quotes, payouts and receipts. Used by the
// REST routes, the x402 routes and webhook events, so all three agree.
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits } from "@payline/shared";
import type { Payout, Quote } from "./payouts.js";

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);
const rate = (units: bigint) => formatUnits(units, 7, 7);
const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

export function quoteBody(q: Quote) {
  return {
    id: q.id,
    amount_ngn: ngn(q.amountKobo),
    pay_usdc: usdc(q.payUsdc),
    fee_usdc: usdc(q.feeUsdc),
    total_usdc: usdc(q.totalUsdc),
    executed_rate: rate(q.executedRate),
    reference_rate: rate(q.referenceRate),
    reference_date: q.referenceDate,
    gap_bps: q.gapBps,
    bank: { code: q.bank.code, name: q.bank.name, account_number: q.bank.accountMasked, account_name: q.bank.accountName },
    expires_at: q.expiresAt.toISOString(),
    created_at: q.createdAt.toISOString(),
  };
}

export function payoutBody(p: Payout, contractId: string) {
  return {
    id: p.id,
    status: p.status,
    quote_id: p.quoteId,
    reference: p.reference,
    amount_ngn: ngn(p.amountKobo),
    total_usdc: usdc(p.totalUsdc),
    funding: {
      mode: p.fundingMode,
      deposit_address: p.depositAddress,
      asset: "USDC",
      amount: usdc(p.totalUsdc),
      funds_deadline: p.fundsDeadline.toISOString(),
    },
    refund_to: p.refundTo,
    stellar_tx: p.depositTx,
    receipt: p.receiptTx ? { contract_id: contractId, tx: p.receiptTx, url: txUrl(p.receiptTx) } : null,
    refund_tx: p.refundTx,
    bank_reference: p.bankReference,
    bank_transfer_id: p.bankTransferId,
    failure: p.failure,
    x402: p.x402 ? { state: p.x402.state, payer: p.x402.payer, transaction: p.x402.tx } : null,
    settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
  };
}

/** The CBN gap in plain words, as on every payslip: "You received 0.8% fewer naira than the CBN rate". */
export function gapSentence(gapBps: number): string {
  if (gapBps === 0) return "You received exactly the CBN rate";
  const abs = Math.abs(gapBps);
  const percent = `${Math.floor(abs / 100)}${abs % 100 ? `.${String(abs % 100).padStart(2, "0").replace(/0$/, "")}` : ""}%`;
  return `You received ${percent} ${gapBps > 0 ? "fewer" : "more"} naira than the CBN rate`;
}

/**
 * A payout's receipt: what was paid, at which rate against the CBN rate, the
 * fee on its own line, and the on-chain transaction that records it. The
 * receipt itself lives in the contract; `receipt` is null until it is written.
 */
export function receiptBody(p: Payout, q: Quote, contractId: string) {
  return {
    payout_id: p.id,
    status: p.status,
    reference: p.reference,
    amount_ngn: ngn(q.amountKobo),
    pay_usdc: usdc(q.payUsdc),
    fee_usdc: usdc(q.feeUsdc),
    total_usdc: usdc(q.totalUsdc),
    executed_rate: rate(q.executedRate),
    reference_rate: rate(q.referenceRate),
    reference_date: q.referenceDate,
    reference_source: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
    gap_bps: q.gapBps,
    gap: gapSentence(q.gapBps),
    bank: { code: q.bank.code, name: q.bank.name, account_number: q.bank.accountMasked, account_name: q.bank.accountName },
    bank_reference: p.bankReference,
    stellar_tx: p.depositTx,
    receipt: p.receiptTx ? { contract_id: contractId, tx: p.receiptTx, url: txUrl(p.receiptTx) } : null,
    refund_tx: p.refundTx,
    settlement: "Live Stellar Testnet settlement · sandbox bank payout",
  };
}

