/**
 * The live demo's payer: a small testnet wallet that pays a PayLine payout
 * over x402 for a visitor, the same way an outside AI agent does
 * (`scripts/agent-pays-bank.ts`). It talks to the public API only: no key,
 * no PayLine internals. Before it signs anything it checks, as any careful
 * agent should, that the network is testnet, that the money goes to the
 * anchor account behind this payout's own deposit address, that the amount
 * to sign is exactly the quoted total, and that the total is within its own
 * cap.
 */
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import type { Payout, Quote } from "@/lib/types";

export const LIVE_NETWORK = "stellar:testnet";

/** The parts of `x402HTTPClient` the payer uses, so tests can stand in for the wallet. */
export interface X402Http {
  getPaymentRequiredResponse(getHeader: (name: string) => string | null | undefined, body?: unknown): PaymentRequired;
  createPaymentPayload(required: PaymentRequired): Promise<PaymentPayload>;
  encodePaymentSignatureHeader(payload: PaymentPayload): Record<string, string>;
  getPaymentSettleResponse(getHeader: (name: string) => string | null | undefined): SettleResponse;
}

export interface PayerDeps {
  readonly apiUrl: string;
  readonly payerAddress: string;
  readonly http: X402Http;
  /** The anchor's base G address behind a muxed deposit address (M...). */
  readonly baseAccountOf: (depositAddress: string) => string;
  readonly fetch?: typeof fetch;
}

export interface LivePayoutRequest {
  readonly amountNgn: number;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly maxUsdc: string;
  readonly reference: string;
}

export interface LivePayoutStarted {
  readonly payout: Payout;
  readonly quote: Quote;
  readonly paymentTx: string | null;
}

/** A failure the visitor can read; `code` is the API's code when it gave one. */
export class LiveDemoError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 502,
    /** True once a payment may have been signed and sent, so the try counts. */
    readonly mayHavePaid = false,
  ) {
    super(message);
    this.name = "LiveDemoError";
  }
}

/** "1.2345" USDC in stroops (USDC on Stellar has 7 decimals). */
export function usdcToStroops(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!match) throw new LiveDemoError("bad_amount", `not a USDC amount: ${amount}`);
  return BigInt(match[1] ?? "0") * 10_000_000n + BigInt((match[2] ?? "").padEnd(7, "0"));
}

const FRIENDLY: Record<string, string> = {
  payer_busy: "Another live payout is settling from the demo wallet. Try again in a few seconds.",
  over_daily_limit: "The demo wallet has reached PayLine's agent limit for today. The sample walk-through still works.",
  over_payment_limit: "That amount is over PayLine's per-payout limit for agents.",
  rate_limited: "The PayLine API is busy. Try again in a minute.",
  bank_unavailable: "The sandbox bank isn't answering right now. Try again in a minute.",
  anchor_unavailable: "The sandbox anchor isn't answering right now. Try again in a minute.",
  anchor_busy: "The sandbox anchor is busy. Try again in a minute.",
  upstream_error: "A service PayLine relies on didn't answer. Try again in a minute.",
  account_not_found: "The sandbox bank didn't recognise the demo account, so nothing was paid.",
};

async function apiError(res: Response, fallback: string): Promise<LiveDemoError> {
  let code = "upstream_error";
  let message = fallback;
  try {
    const body = (await res.json()) as { code?: unknown; message?: unknown };
    if (typeof body.code === "string") code = body.code;
    if (typeof body.message === "string") message = body.message;
  } catch {
    // Not JSON: keep the fallback.
  }
  return new LiveDemoError(code, FRIENDLY[code] ?? message, res.status === 429 || res.status === 409 ? res.status : res.status >= 500 ? 502 : 422);
}

type Offer = PaymentRequired & { quote: Quote; payout: Payout };

export async function startLivePayout(deps: PayerDeps, request: LivePayoutRequest): Promise<LivePayoutStarted> {
  const doFetch = deps.fetch ?? fetch;
  const body = JSON.stringify({
    amount_ngn: String(request.amountNgn),
    bank_code: request.bankCode,
    account_number: request.accountNumber,
    reference: request.reference,
    refund_to: deps.payerAddress,
  });
  const post = (headers: Record<string, string> = {}) =>
    doFetch(`${deps.apiUrl}/v1/x402/payouts`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, cache: "no-store" });

  // 1. Ask. No payment yet, so PayLine answers 402 with a firm quote and the exact price.
  const first = await post();
  if (first.status !== 402) throw await apiError(first, `PayLine answered ${first.status} instead of a price.`);
  const offer = (await first.json()) as Offer;
  const required = deps.http.getPaymentRequiredResponse((name) => first.headers.get(name), offer);
  const accepted = required.accepts[0];
  if (!accepted) throw new LiveDemoError("no_payment_option", "PayLine offered no way to pay.");

  // 2. The payer's own checks, before it signs anything.
  if (accepted.network !== LIVE_NETWORK) throw new LiveDemoError("wrong_network", "PayLine asked for a network other than Stellar testnet.");
  if (accepted.payTo !== deps.baseAccountOf(offer.payout.funding.deposit_address)) {
    throw new LiveDemoError("wrong_recipient", "The payment would not go to the anchor behind this payout's deposit address.");
  }
  const total = usdcToStroops(offer.quote.total_usdc);
  if (BigInt(accepted.amount) !== total) throw new LiveDemoError("wrong_amount", "The amount to sign is not the quoted total.");
  if (total > usdcToStroops(request.maxUsdc)) throw new LiveDemoError("over_wallet_cap", `The quote is over the demo wallet's cap of ${request.maxUsdc} USDC.`, 422);

  // 3. Sign the USDC transfer and send the same request again with the payment.
  const payload = await deps.http.createPaymentPayload(required);
  let paid: Response;
  try {
    paid = await post(deps.http.encodePaymentSignatureHeader(payload));
  } catch {
    throw new LiveDemoError("upstream_error", "The payment was signed but PayLine didn't answer. Check the demo wallet before trying again.", 502, true);
  }
  if (paid.status !== 200 && paid.status !== 202) {
    const error = await apiError(paid, `PayLine answered ${paid.status} after the payment.`);
    throw new LiveDemoError(error.code, error.message, error.status, true);
  }
  const payout = (await paid.json()) as Payout;
  let paymentTx: string | null = payout.x402?.transaction ?? payout.stellar_tx ?? null;
  if (paid.status === 200) {
    try {
      const settle = deps.http.getPaymentSettleResponse((name) => paid.headers.get(name));
      if (!settle.success) throw new LiveDemoError("settle_failed", "The x402 facilitator reported that the payment failed.", 502, true);
      paymentTx = settle.transaction || paymentTx;
    } catch (e) {
      if (e instanceof LiveDemoError) throw e;
      // No PAYMENT-RESPONSE header (a repeat of a settled request): keep the payout's own record.
    }
  }
  return { payout, quote: offer.quote, paymentTx };
}

/** Reads an x402 payout by id from the public API. */
export async function readLivePayout(apiUrl: string, id: string, doFetch: typeof fetch = fetch): Promise<Payout> {
  const res = await doFetch(`${apiUrl}/v1/x402/payouts/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (res.status !== 200) throw await apiError(res, `PayLine answered ${res.status} for that payout.`);
  return (await res.json()) as Payout;
}
