// Routes that need no key, for AI agents that pay over x402 and for the MCP
// server: an account-name check and an indicative price. Both move no money.
// They are rate limited per caller, because an open name lookup could
// otherwise be used to enumerate bank accounts.
import type { FastifyInstance } from "fastify";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, maskAccount, parseNgn } from "@payline/shared";
import type { Banks } from "./banks.js";
import type { PayoutService } from "./payouts.js";
import type { RateLimiter } from "./rate-limit.js";

export interface PublicRoutesOptions {
  readonly banks: Banks;
  readonly payouts: PayoutService;
  readonly limiter: RateLimiter;
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);
const AMOUNT_NGN = { type: "string", pattern: "^[0-9]{1,10}(\\.[0-9]{1,2})?$" } as const;

export function registerPublicRoutes(app: FastifyInstance, o: PublicRoutesOptions): void {
  app.post<{ Body: { bank_code: string; account_number: string } }>(
    "/v1/public/bank-accounts/resolve",
    {
      schema: {
        body: {
          type: "object",
          required: ["bank_code", "account_number"],
          additionalProperties: false,
          properties: { bank_code: { type: "string", pattern: "^[0-9]{3,6}$" }, account_number: { type: "string", pattern: "^[0-9]{10}$" } },
        },
      },
    },
    async (request) => {
      await o.limiter.hitIp("resolve", request.ip);
      const r = await o.banks.resolve(request.body.bank_code, request.body.account_number);
      // The number is masked: the caller already has it, and responses get logged.
      return { bank_code: r.bankCode, bank_name: r.bankName, account_number: maskAccount(r.accountNumber), account_name: r.accountName };
    },
  );

  app.get<{ Querystring: { amount_ngn: string } }>(
    "/v1/public/price",
    { schema: { querystring: { type: "object", required: ["amount_ngn"], additionalProperties: false, properties: { amount_ngn: AMOUNT_NGN } } } },
    async (request) => {
      await o.limiter.hitIp("price", request.ip);
      const p = await o.payouts.indicativePrice(parseNgn(request.query.amount_ngn));
      return {
        amount_ngn: ngn(p.amountKobo),
        pay_usdc: usdc(p.payUsdc),
        fee_usdc: usdc(p.feeUsdc),
        total_usdc: usdc(p.totalUsdc),
        indicative: true,
        note: "Indicative only. The firm price, with the bank's account name, comes in the 402 from POST /v1/x402/payouts and holds for 5 minutes.",
      };
    },
  );
}
