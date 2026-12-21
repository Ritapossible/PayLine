import type { FastifyInstance } from "fastify";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { parseNgn } from "@payline/shared";
import { ApiError } from "./errors.js";
import type { PayoutService } from "./payouts.js";
import type { RateLimiter } from "./rate-limit.js";
import { payoutBody, quoteBody } from "./bodies.js";
import type { ReceiptReader } from "./chain-receipts.js";
import { receiptWithProof } from "./receipts.js";
import type { X402Service } from "./x402.js";

/** How stale the public x402 read may be before it asks the anchor again. */
export const PUBLIC_READ_MAX_AGE_MS = 5_000;

export interface X402RoutesOptions {
  readonly x402: X402Service;
  readonly payouts: PayoutService;
  readonly contractId: string;
  readonly limiter: RateLimiter;
  readonly receipts: ReceiptReader;
}

interface Body {
  amount_ngn: string;
  bank_code: string;
  account_number: string;
  reference: string;
  refund_to: string;
}

export function registerX402Routes(app: FastifyInstance, o: X402RoutesOptions): void {
  app.post<{ Body: Body }>(
    "/v1/x402/payouts",
    {
      schema: {
        body: {
          type: "object",
          required: ["amount_ngn", "bank_code", "account_number", "reference", "refund_to"],
          additionalProperties: false,
          properties: {
            amount_ngn: { type: "string", pattern: "^[0-9]{1,10}(\\.[0-9]{1,2})?$" },
            bank_code: { type: "string", pattern: "^[0-9]{3,6}$" },
            account_number: { type: "string", pattern: "^[0-9]{10}$" },
            reference: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,64}$" },
            refund_to: { type: "string", pattern: "^G[A-Z2-7]{55}$" },
          },
        },
      },
    },
    async (request, reply) => {
      // Each call without a payment asks the anchor for a firm quote, so keyless callers are limited per IP.
      await o.limiter.hitIp("x402", request.ip);
      const b = request.body;
      // x402 v2 sends PAYMENT-SIGNATURE; v1 clients send X-PAYMENT.
      const header = request.headers["payment-signature"] ?? request.headers["x-payment"];
      if (Array.isArray(header)) throw new ApiError("invalid_request", "send one payment header");
      if (header === undefined) await o.limiter.hit("x402_all", "all");
      const outcome = await o.x402.handle(
        { amountKobo: parseNgn(b.amount_ngn), bankCode: b.bank_code, accountNumber: b.account_number, reference: b.reference, refundTo: b.refund_to },
        header,
      );
      reply.header("cache-control", "private, no-store");
      switch (outcome.kind) {
        case "payment_required":
          return reply
            .status(402)
            .header("payment-required", encodePaymentRequiredHeader(outcome.paymentRequired))
            // The account holder's name is masked: an unpaid 402 must not work as a free name lookup.
            // Check the full name first with POST /v1/public/bank-accounts/resolve.
            .send({ ...outcome.paymentRequired, quote: quoteBody(outcome.quote, { maskName: true }), payout: payoutBody(outcome.payout, o.contractId) });
        case "paid":
          if (outcome.settlement) reply.header("payment-response", encodePaymentResponseHeader(outcome.settlement));
          return reply.status(200).send(payoutBody(outcome.payout, o.contractId));
        case "in_progress":
          return reply.status(202).send(payoutBody(outcome.payout, o.contractId));
      }
    },
  );

  // Agents have no key: an x402 payout is readable by its id (80 random bits), and only x402 payouts are.
  const agentPayout = async (id: string, ip: string) => {
    await o.limiter.hitIp("read", ip);
    const stored = await o.payouts.stored(id);
    if (!stored?.createdByAgent) throw new ApiError("not_found", "no such payout");
    // Read from the anchor at most every few seconds per payout, however often agents poll; the worker keeps it current too.
    return o.payouts.getPayout(stored.organizationId, stored.id, { maxAgeMs: PUBLIC_READ_MAX_AGE_MS });
  };

  app.get<{ Params: { id: string } }>("/v1/x402/payouts/:id", async (request) => payoutBody(await agentPayout(request.params.id, request.ip), o.contractId));

  // The receipt of an x402 payout: rate against the CBN rate, the fee on its own line, and the on-chain proof.
  // Until the payout is funded the account holder's name is masked, as in the 402.
  app.get<{ Params: { id: string } }>("/v1/x402/payouts/:id/receipt", async (request) => {
    const payout = await agentPayout(request.params.id, request.ip);
    const unfunded = payout.status === "awaiting_funds" || payout.status === "expired";
    return receiptWithProof(payout, await o.payouts.getQuote(payout.organizationId, payout.quoteId), { reader: o.receipts, contractId: o.contractId, maskName: unfunded });
  });
}
