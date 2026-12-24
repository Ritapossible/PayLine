import type { FastifyInstance } from "fastify";
import { SOURCE_CHAINS } from "@payline/chains";
import type { Authenticator } from "./auth.js";
import { fundingBody, type FundingService } from "./funding.js";

export interface FundingRoutesOptions {
  readonly auth: Authenticator;
  readonly funding: FundingService;
}

/**
 * Treasury funding over Circle CCTP. Signed-in employer only, like payroll: a
 * leaked API key cannot start or relink a funding intent.
 */
export function registerFundingRoutes(app: FastifyInstance, o: FundingRoutesOptions): void {
  app.post<{ Body: { source_chain: string; amount_usdc: string; reference: string } }>(
    "/v1/funding/cctp",
    {
      schema: {
        body: {
          type: "object",
          required: ["source_chain", "amount_usdc", "reference"],
          additionalProperties: false,
          properties: {
            source_chain: { type: "string", enum: [...SOURCE_CHAINS] },
            amount_usdc: { type: "string", minLength: 1, maxLength: 24 },
            reference: { type: "string", minLength: 1, maxLength: 100, pattern: "\\S" },
          },
        },
      },
    },
    async (request, reply) => {
      const session = await o.auth.session(request.headers.authorization);
      const { intent, created } = await o.funding.create(session, {
        sourceChain: request.body.source_chain,
        amountUsdc: request.body.amount_usdc,
        reference: request.body.reference,
      });
      return reply.status(created ? 201 : 200).send(fundingBody(intent));
    },
  );

  app.get("/v1/funding/cctp", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return { data: (await o.funding.list(session)).map(fundingBody) };
  });

  app.get<{ Params: { id: string } }>("/v1/funding/cctp/:id", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return fundingBody(await o.funding.get(session, request.params.id));
  });

  // A transfer whose Stellar mint was refused (the account couldn't hold USDC yet): try the mint again.
  app.post<{ Params: { id: string } }>("/v1/funding/cctp/:id/retry", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    return fundingBody(await o.funding.retry(session, request.params.id));
  });

  app.post<{ Params: { id: string }; Body: { tx_hash: string } }>(
    "/v1/funding/cctp/:id/burn",
    {
      schema: {
        body: { type: "object", required: ["tx_hash"], additionalProperties: false, properties: { tx_hash: { type: "string", maxLength: 66 } } },
      },
    },
    async (request) => {
      const session = await o.auth.session(request.headers.authorization);
      return fundingBody(await o.funding.submitBurn(session, request.params.id, request.body.tx_hash));
    },
  );
}
