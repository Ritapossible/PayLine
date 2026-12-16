import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { BankRailError } from "@payline/bank-rail";
import { MoneyError, NGN_DECIMALS, USDC_DECIMALS, formatUnits, parseNgn } from "@payline/shared";
import { priceNairaPayout, PricingError } from "../pricing.js";
import { QuoteError, type QuoteService } from "../quotes.js";
import { armPayout, disarmPayout, getPayout, nameTransaction, getQuote, type PayoutRow, type QuoteRow } from "../store.js";
import type { Db } from "../db/index.js";
import type { ReferenceRate } from "@payline/shared";
import { Sep10Error, type Sep10 } from "@payline/stellar";
import { assetIds, priceBody, quoteBody, ratio } from "./sep38.js";

export interface ServerOptions {
  readonly db: Db;
  readonly quotes: QuoteService;
  readonly sep10: Sep10;
  readonly referenceRate: () => Promise<ReferenceRate>;
  readonly usdcIssuer: string;
  readonly signingKey: string;
  readonly anchorAccount: string;
  readonly networkPassphrase: string;
  /** Public base URL of this server, e.g. https://anchor.payline.dev. */
  readonly baseUrl: string;
  readonly spreadBps: number;
  readonly feeBps: number;
  readonly logger?: boolean;
}

/** Errors that are the caller's fault, mapped to a status and a stable code. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const QUOTE_STATUS: Record<QuoteError["code"], number> = {
  unknown_bank: 400,
  quote_not_found: 404,
  quote_expired: 409,
  quote_used: 409,
  reference_conflict: 409,
  invalid_refund_address: 400,
  invalid_reference: 400,
};

const CONTEXTS = ["sep6", "sep31"];

export function buildServer(o: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 16 * 1024 });
  const ids = assetIds(o.usdcIssuer);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.status(error.status).send({ error: error.message, code: error.code });
    if (error instanceof Sep10Error) return reply.status(401).send({ error: error.message, code: "unauthorized" });
    if (error instanceof QuoteError) return reply.status(QUOTE_STATUS[error.code]).send({ error: error.message, code: error.code });
    if (error instanceof PricingError || error instanceof MoneyError) return reply.status(400).send({ error: error.message, code: "invalid_amount" });
    if (error instanceof BankRailError) {
      if (error.code === "invalid_request" || error.code === "rejected") return reply.status(400).send({ error: error.message, code: "bank_rejected" });
      return reply.status(502).send({ error: "the bank provider is unavailable; try again", code: "bank_unavailable" });
    }
    const validation = (error as { validation?: unknown }).validation;
    if (validation) return reply.status(400).send({ error: (error as Error).message, code: "invalid_request" });
    app.log.error(error);
    return reply.status(500).send({ error: "internal error", code: "internal" });
  });

  const authed = (request: FastifyRequest) => o.sep10.verify(request.headers.authorization);

  app.get("/health", () => ({ ok: true }));

  app.get("/.well-known/stellar.toml", (_request, reply) =>
    reply.type("text/plain").send(
      [
        `NETWORK_PASSPHRASE="${o.networkPassphrase}"`,
        `SIGNING_KEY="${o.signingKey}"`,
        `WEB_AUTH_ENDPOINT="${o.baseUrl}/auth"`,
        `ANCHOR_QUOTE_SERVER="${o.baseUrl}/sep38"`,
        `ACCOUNTS=["${o.anchorAccount}"]`,
        "",
        "[DOCUMENTATION]",
        `ORG_NAME="Payline (sandbox anchor, Stellar testnet)"`,
        `ORG_DESCRIPTION="Testnet-only anchor: USDC in, naira out through a provider sandbox. No real money moves."`,
        "",
        "[[CURRENCIES]]",
        `code="USDC"`,
        `issuer="${o.usdcIssuer}"`,
        `status="test"`,
        "",
      ].join("\n"),
    ),
  );

  // SEP-10
  app.get<{ Querystring: { account: string } }>(
    "/auth",
    { schema: { querystring: { type: "object", required: ["account"], properties: { account: { type: "string" } } } } },
    (request) => ({ transaction: o.sep10.challenge(request.query.account), network_passphrase: o.networkPassphrase }),
  );
  app.post<{ Body: { transaction: string } }>(
    "/auth",
    { schema: { body: { type: "object", required: ["transaction"], properties: { transaction: { type: "string", maxLength: 8192 } } } } },
    async (request) => ({ token: await o.sep10.token(request.body.transaction) }),
  );

  // SEP-38
  app.get("/sep38/info", () => ({
    assets: [
      { asset: ids.usdc },
      {
        asset: ids.ngn,
        country_codes: ["NG"],
        buy_delivery_methods: [{ name: "bank_account", description: "Nigerian bank account (NUBAN), paid through the provider sandbox" }],
      },
    ],
  }));

  app.get<{ Querystring: { sell_asset?: string; sell_amount?: string; buy_asset?: string; buy_amount?: string } }>(
    "/sep38/prices",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { sell_asset: { type: "string" }, sell_amount: { type: "string" }, buy_asset: { type: "string" }, buy_amount: { type: "string" } },
        },
      },
    },
    async (request) => {
      const q = request.query;
      const offered = await offeredRate();
      // Indicative only. USDC per naira, before the fee.
      const price = ratio(10n ** 7n, 7, offered, 7);
      if (q.sell_asset === ids.usdc && q.sell_amount !== undefined) {
        return { buy_assets: [{ asset: ids.ngn, price, decimals: NGN_DECIMALS }] };
      }
      if (q.buy_asset === ids.ngn && q.buy_amount !== undefined) {
        return { sell_assets: [{ asset: ids.usdc, price, decimals: USDC_DECIMALS }] };
      }
      throw new HttpError(400, "unsupported_pair", `this anchor sells ${ids.ngn} for ${ids.usdc}`);
    },
  );

  app.get<{ Querystring: { sell_asset: string; buy_asset: string; buy_amount?: string; sell_amount?: string; context: string } }>(
    "/sep38/price",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["sell_asset", "buy_asset", "context"],
          properties: {
            sell_asset: { type: "string" },
            buy_asset: { type: "string" },
            buy_amount: { type: "string" },
            sell_amount: { type: "string" },
            context: { type: "string" },
          },
        },
      },
    },
    async (request) => {
      const q = request.query;
      checkPair(q.sell_asset, q.buy_asset, q.context);
      const amountKobo = buyAmount(q.buy_amount, q.sell_amount);
      const reference = await o.referenceRate();
      const price = priceNairaPayout({ amountKobo, referenceRate: reference.rate, spreadBps: o.spreadBps, feeBps: o.feeBps });
      return priceBody(price, ids);
    },
  );

  interface QuoteBody {
    sell_asset: string;
    buy_asset: string;
    buy_amount?: string;
    sell_amount?: string;
    context: string;
    buy_delivery_method?: string;
    payline_bank_code: string;
    payline_account_number: string;
  }
  app.post<{ Body: QuoteBody }>(
    "/sep38/quote",
    {
      schema: {
        body: {
          type: "object",
          required: ["sell_asset", "buy_asset", "context", "payline_bank_code", "payline_account_number"],
          properties: {
            sell_asset: { type: "string" },
            buy_asset: { type: "string" },
            buy_amount: { type: "string" },
            sell_amount: { type: "string" },
            context: { type: "string" },
            buy_delivery_method: { type: "string" },
            expire_after: { type: "string" },
            payline_bank_code: { type: "string", pattern: "^[0-9]{3,6}$" },
            payline_account_number: { type: "string", pattern: "^[0-9]{10}$" },
          },
        },
      },
    },
    async (request, reply) => {
      const account = await authed(request);
      const b = request.body;
      checkPair(b.sell_asset, b.buy_asset, b.context);
      if (b.buy_delivery_method !== undefined && b.buy_delivery_method !== "bank_account") {
        throw new HttpError(400, "unsupported_delivery_method", "the only delivery method is bank_account");
      }
      const quote = await o.quotes.createQuote({
        amountKobo: buyAmount(b.buy_amount, b.sell_amount),
        bankCode: b.payline_bank_code,
        accountNumber: b.payline_account_number,
        account,
      });
      return reply.status(201).send(quoteBody(quote, ids));
    },
  );

  app.get<{ Params: { id: string } }>("/sep38/quote/:id", async (request) => {
    const account = await authed(request);
    return quoteBody(await ownQuote(request.params.id, account), ids);
  });

  // Payouts (Payline): turn a firm quote into a payout with its own deposit address.
  app.post<{ Body: { quote_id: string; reference: string; refund_to?: string } }>(
    "/payouts",
    {
      schema: {
        body: {
          type: "object",
          required: ["quote_id", "reference"],
          properties: { quote_id: { type: "string", maxLength: 64 }, reference: { type: "string", maxLength: 64 }, refund_to: { type: "string" } },
        },
      },
    },
    async (request, reply) => {
      const account = await authed(request);
      const b = request.body;
      const payout = await o.quotes.createPayout({
        quoteId: b.quote_id,
        reference: b.reference,
        account,
        ...(b.refund_to === undefined ? {} : { refundTo: b.refund_to }),
      });
      const quote = await ownQuote(payout.quoteId, account);
      return reply.status(201).send(payoutBody(payout, quote));
    },
  );

  app.get<{ Params: { id: string } }>("/payouts/:id", async (request) => {
    const account = await authed(request);
    const payout = await ownPayout(request.params.id, account);
    return payoutBody(payout, await ownQuote(payout.quoteId, account));
  });

  // x402: the owner names the wallet whose plain transfer to the anchor's G address funds the payout.
  // Once settled, the owner also names the transaction, so the watcher matches it exactly.
  app.put<{ Params: { id: string }; Body: { payer: string; transaction?: string } }>(
    "/payouts/:id/payer",
    {
      schema: {
        body: {
          type: "object",
          required: ["payer"],
          additionalProperties: false,
          properties: { payer: { type: "string", pattern: "^G[A-Z2-7]{55}$" }, transaction: { type: "string", pattern: "^[0-9a-f]{64}$" } },
        },
      },
    },
    async (request) => {
      const account = await authed(request);
      const owned = await ownPayout(request.params.id, account);
      const { payer, transaction } = request.body;
      if (transaction !== undefined) {
        const named = await nameTransaction(o.db, owned.id, payer, transaction);
        if (!named) throw new HttpError(409, "payout_closed", "this payout is not waiting for a transfer from this wallet, or expects another transaction");
        return payoutBody(named, await ownQuote(named.quoteId, account));
      }
      const result = await armPayout(o.db, owned.id, payer);
      switch (result.kind) {
        case "armed":
          return payoutBody(result.payout, await ownQuote(result.payout.quoteId, account));
        case "other_payer":
          throw new HttpError(409, "payer_conflict", "this payout is already expecting another wallet");
        case "payer_busy":
          throw new HttpError(409, "payer_busy", "this wallet already has a payout waiting for its transfer; try again when that one is funded or expires");
        case "closed":
          throw new HttpError(409, "payout_closed", "this payout is no longer waiting for funds");
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/payouts/:id/payer", async (request) => {
    const account = await authed(request);
    const owned = await ownPayout(request.params.id, account);
    await disarmPayout(o.db, owned.id);
    const now = await ownPayout(owned.id, account);
    return payoutBody(now, await ownQuote(now.quoteId, account));
  });

  async function ownPayout(id: string, account: string): Promise<PayoutRow> {
    const payout = await getPayout(o.db, id);
    if (!payout || payout.account !== account) throw new HttpError(404, "payout_not_found", "payout not found");
    return payout;
  }

  async function ownQuote(id: string, account: string): Promise<QuoteRow> {
    const quote = await getQuote(o.db, id);
    if (!quote || quote.account !== account) throw new HttpError(404, "quote_not_found", "quote not found");
    return quote;
  }

  async function offeredRate(): Promise<bigint> {
    const reference = await o.referenceRate();
    return (reference.rate * BigInt(10_000 - o.spreadBps)) / 10_000n;
  }

  function checkPair(sell: string, buy: string, context: string): void {
    if (sell !== ids.usdc || buy !== ids.ngn) throw new HttpError(400, "unsupported_pair", `this anchor sells ${ids.ngn} for ${ids.usdc}`);
    if (!CONTEXTS.includes(context)) throw new HttpError(400, "unsupported_context", "context must be sep6 or sep31");
  }

  function buyAmount(buy: string | undefined, sell: string | undefined): bigint {
    if (sell !== undefined) throw new HttpError(400, "buy_amount_required", "this anchor quotes a fixed naira amount: send buy_amount, not sell_amount");
    if (buy === undefined) throw new HttpError(400, "buy_amount_required", "buy_amount is required");
    return parseNgn(buy);
  }

  return app;
}

/** What the payer needs to fund a payout, and where it stands. */
export function payoutBody(payout: PayoutRow, quote: QuoteRow) {
  return {
    id: payout.id,
    status: payout.status,
    quote_id: payout.quoteId,
    reference: payout.reference,
    amount_ngn: formatUnits(quote.amountKobo, NGN_DECIMALS, NGN_DECIMALS),
    total_usdc: formatUnits(quote.totalUsdc, USDC_DECIMALS, USDC_DECIMALS),
    funding: {
      mode: "deposit",
      deposit_address: payout.depositAddress,
      // x402: also accepted as a plain transfer to the anchor's G address from this wallet.
      expected_payer: payout.expectedPayer,
      expected_tx: payout.expectedTx,
      asset: "USDC",
      amount: formatUnits(quote.totalUsdc, USDC_DECIMALS, USDC_DECIMALS),
      funds_deadline: payout.fundsDeadline.toISOString(),
      note: "Send exactly this amount before the deadline. Any other amount, or a late payment, is returned to the sender.",
    },
    refund_to: payout.refundTo,
    stellar: { deposit_tx: payout.depositTx, receipt_tx: payout.recordTx, refund_tx: payout.refundTx },
    bank: {
      provider: payout.bankProvider,
      status: payout.bankStatus,
      transfer_id: payout.bankTransferId,
      reference: payout.bankReference,
    },
    failure: payout.failure,
    created_at: payout.createdAt.toISOString(),
    updated_at: payout.updatedAt.toISOString(),
  };
}
