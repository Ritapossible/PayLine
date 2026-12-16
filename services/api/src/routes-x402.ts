import type { FastifyInstance } from "fastify";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { parseNgn } from "@payline/shared";
import { ApiError } from "./errors.js";
import type { PayoutService } from "./payouts.js";
import { payoutBody, quoteBody } from "./routes-payouts.js";
import type { X402Service } from "./x402.js";

export interface X402RoutesOptions {
  readonly x402: X402Service;
  readonly payouts: PayoutService;
  readonly contractId: string;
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
      const b = request.body;
      // x402 v2 sends PAYMENT-SIGNATURE; v1 clients send X-PAYMENT.
      const header = request.headers["payment-signature"] ?? request.headers["x-payment"];
      if (Array.isArray(header)) throw new ApiError("invalid_request", "send one payment header");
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
            .send({ ...outcome.paymentRequired, quote: quoteBody(outcome.quote), payout: payoutBody(outcome.payout, o.contractId) });
        case "paid":
          if (outcome.settlement) reply.header("payment-response", encodePaymentResponseHeader(outcome.settlement));
          return reply.status(200).send(payoutBody(outcome.payout, o.contractId));
        case "in_progress":
          return reply.status(202).send(payoutBody(outcome.payout, o.contractId));
      }
    },
  );

  // Agents have no key: an x402 payout is readable by its id (80 random bits), and only x402 payouts are.
  app.get<{ Params: { id: string } }>("/v1/x402/payouts/:id", async (request) => {
    const stored = await o.payouts.stored(request.params.id);
    if (!stored?.createdByAgent) throw new ApiError("not_found", "no such payout");
    return payoutBody(await o.payouts.getPayout(stored.organizationId, stored.id), o.contractId);
  });
}
