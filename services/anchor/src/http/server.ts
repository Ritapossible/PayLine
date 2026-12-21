import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import { BankRailError } from "@payline/bank-rail";
import { MoneyError, NGN_DECIMALS, USDC_DECIMALS, formatUnits, maskAccount, parseNgn, parseUsdc } from "@payline/shared";
import { priceAmount, PricingError, type QuoteAmount } from "../pricing.js";
import { QuoteError, type QuoteService } from "../quotes.js";
import { armPayout, disarmPayout, getPayout, nameTransaction, getQuote, type PayoutRow, type QuoteRow } from "../store.js";
import type { Db } from "../db/index.js";
import { PayrollLegError, legsOfRun, registerPayrollLegs, type PayrollLegRow } from "../payroll.js";
import type { BankAccountRow } from "../store.js";
import type { ReferenceRate } from "@payline/shared";
import { Sep10Error, type Sep10 } from "@payline/stellar";
import { assetIds, priceBody, quoteBody, ratio, unboundQuoteBody } from "./sep38.js";
import { registerSepRoutes } from "./sep.js";
import { DAILY_NAME_CHECKS, RateLimited, RateLimiter, ipKey, spendNameCheck } from "./limits.js";
import type { CustomerService } from "../sep/customers.js";
import type { SepTransactions } from "../sep/transactions.js";

export interface ServerOptions {
  readonly db: Db;
  readonly quotes: QuoteService;
  readonly sep10: Sep10;
  readonly referenceRate: () => Promise<ReferenceRate>;
  readonly usdcIssuer: string;
  readonly signingKey: string;
  readonly anchorAccount: string;
  readonly networkPassphrase: string;
  /** Public base URL of this server, e.g. https://anchor.payline.r3ta.xyz. */
  readonly baseUrl: string;
  readonly spreadBps: number;
  readonly feeBps: number;
  readonly logger?: boolean;
  /** SEP-6, SEP-12, SEP-24 and SEP-31. Left out, only SEP-10, SEP-38 and Payline's own routes are served. */
  readonly sep?: { readonly customers: CustomerService; readonly transactions: SepTransactions };
  /**
   * The SEP-10 accounts of Payline's own API (ANCHOR_API_CLIENTS). Only they
   * may use Payline's private routes (/payouts, /bank-accounts, /payroll) and
   * the payline_bank_* quote fields. Left out, nobody may.
   */
  readonly apiClients?: readonly string[];
  /** How far to believe X-Forwarded-For (ANCHOR_TRUST_PROXY, as the API's API_TRUST_PROXY). */
  readonly trustProxy?: boolean | number | readonly string[];
  /** Per-minute limits; tests pass their own. */
  readonly limiter?: RateLimiter;
  /** Bank name checks per SEP-10 account per UTC day (not for API clients). */
  readonly dailyNameChecks?: number;
  /** What /health answers (health.ts). Left out, /health only says the HTTP side is up. */
  readonly health?: () => Promise<{ readonly status: number; readonly body: unknown }>;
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
  unknown_bank_account: 404,
  quote_not_found: 404,
  quote_expired: 409,
  quote_used: 409,
  reference_conflict: 409,
  invalid_refund_address: 400,
  invalid_reference: 400,
  oracle_unavailable: 503,
  rate_off_oracle: 503,
};

const CONTEXTS = ["sep6", "sep31"];

/**
 * Fastify's own `trustProxy: <number>` trusts nothing, so a hop count becomes a
 * function: the socket peer and the next hops - 1 addresses are proxies, and the
 * address before them is the caller (as services/api does).
 */
export function fastifyTrustProxy(trust: boolean | number | readonly string[] = false): NonNullable<FastifyServerOptions["trustProxy"]> {
  if (typeof trust === "number") return (_address: string, hop: number) => hop < trust;
  return typeof trust === "object" ? [...trust] : trust;
}

/** The path without its query string: SEP-6 queries carry names and account numbers, SEP-24 links a form token. */
export const pathOnly = (url: string): string => url.split("?")[0] ?? url;

/** The SEP routes a browser wallet calls from another origin. Payline's private routes are not among them. */
export function isSepRoute(url: string): boolean {
  const path = pathOnly(url);
  if (path === "/.well-known/stellar.toml" || path === "/auth") return true;
  if (path.startsWith("/sep24/form/")) return false; // the hosted form is a page, not an API
  return ["/sep6/", "/sep24/", "/sep31/", "/sep38/", "/kyc/"].some((prefix) => path.startsWith(prefix));
}

export function buildServer(o: ServerOptions): FastifyInstance {
  // Requests are logged by path only: no query strings, no headers.
  const logger: FastifyServerOptions["logger"] = o.logger
    ? { serializers: { req: (request: FastifyRequest) => ({ method: request.method, url: pathOnly(request.url), remoteAddress: request.ip }) } }
    : false;
  const app = Fastify({ logger, bodyLimit: 16 * 1024, trustProxy: fastifyTrustProxy(o.trustProxy) });
  const apiClients = new Set(o.apiClients ?? []);
  const limiter = o.limiter ?? new RateLimiter();
  /** Whether the request carries a valid SEP-10 token of one of Payline's API clients. */
  const isApiClientRequest = async (request: FastifyRequest): Promise<boolean> => {
    if (!apiClients.size || !request.headers.authorization) return false;
    try {
      return apiClients.has(await o.sep10.verify(request.headers.authorization));
    } catch {
      return false;
    }
  };

  // Every route but the health check and stellar.toml counts against the caller's per-minute limit.
  app.addHook("onRequest", async (request, reply) => {
    if (isSepRoute(request.url)) {
      // SEP-1/10/6/12/24/31/38 are called by browser wallets on other origins. Tokens travel in the
      // Authorization header, never cookies, so allowing any origin exposes nothing.
      void reply.header("access-control-allow-origin", "*");
    }
    const path = pathOnly(request.url);
    if (request.method === "OPTIONS" || path === "/health" || path === "/.well-known/stellar.toml") return;
    // Payline's API calls from one address for everyone it serves; it has its own per-account limits.
    if (await isApiClientRequest(request)) return;
    limiter.hit("general_ip", ipKey(request.ip));
  });
  app.route({
    method: "OPTIONS",
    url: "*",
    handler: (request, reply) => {
      if (!isSepRoute(request.url)) return reply.status(404).send({ error: "not found", code: "not_found" });
      return reply
        .status(204)
        .header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
        .header("access-control-allow-headers", "Authorization, Content-Type")
        .header("access-control-max-age", "600")
        .send();
    },
  });
  const ids = assetIds(o.usdcIssuer);
  // SEP-12, SEP-24 and SEP-31 clients may send form or multipart bodies. Files are not accepted.
  void app.register(formbody, { bodyLimit: 16 * 1024 });
  void app.register(multipart, { attachFieldsToBody: "keyValues", limits: { files: 0, fields: 40, fieldSize: 1024 } });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) return reply.status(error.status).send({ error: error.message, code: error.code });
    if (error instanceof RateLimited) return reply.status(429).header("retry-after", String(error.retryAfterSeconds)).send({ error: error.message, code: "rate_limited" });
    // SEP-12 and SEP-31 name this response: 403 with type authentication_required.
    if (error instanceof Sep10Error) return reply.status(403).send({ type: "authentication_required", error: error.message, code: "unauthorized" });
    if (error instanceof QuoteError) return reply.status(QUOTE_STATUS[error.code]).send({ error: error.message, code: error.code });
    if (error instanceof PayrollLegError) {
      return reply.status(error.code === "quote_not_found" ? 404 : error.code === "invalid_leg" ? 400 : 409).send({ error: error.message, code: error.code });
    }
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

  /** Payline's private routes: only the API's own SEP-10 accounts. */
  const apiClient = async (request: FastifyRequest): Promise<string> => {
    const account = await authed(request);
    if (!apiClients.has(account)) throw new HttpError(403, "forbidden", "this route is for Payline's API only");
    return account;
  };

  /**
   * Before any call that asks the bank for an account name: per-IP and
   * per-account limits, and a daily cap per account (not for API clients).
   */
  const beforeBankCall = async (request: FastifyRequest, account: string): Promise<void> => {
    if (apiClients.has(account)) {
      // The API is one address serving everyone; only its account limit applies.
      limiter.hit("bank_api_client", account);
      return;
    }
    limiter.hit("bank_ip", ipKey(request.ip));
    limiter.hit("bank_account", account);
    await spendNameCheck(o.db, account, o.dailyNameChecks ?? DAILY_NAME_CHECKS);
  };

  // SEP-10: a bad account or challenge at /auth is the client's request error (400).
  // A missing or bad token on the protected endpoints is 403 authentication_required.
  const asBadRequest = (error: unknown): never => {
    if (error instanceof Sep10Error) throw new HttpError(400, "invalid_challenge", error.message);
    throw error;
  };
  const challengeStep = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      return asBadRequest(error);
    }
  };
  const challengeStepAsync = <T>(work: () => Promise<T>): Promise<T> => work().catch(asBadRequest);

  app.get("/health", async (_request, reply) => {
    if (!o.health) return { ok: true };
    const report = await o.health();
    return reply.status(report.status).header("cache-control", "no-store").send(report.body);
  });

  app.get("/.well-known/stellar.toml", (_request, reply) =>
    reply
      .type("text/plain")
      .header("access-control-allow-origin", "*")
      .send(
        [
          `VERSION="2.7.0"`,
          `NETWORK_PASSPHRASE="${o.networkPassphrase}"`,
          `SIGNING_KEY="${o.signingKey}"`,
          `WEB_AUTH_ENDPOINT="${o.baseUrl}/auth"`,
          `ANCHOR_QUOTE_SERVER="${o.baseUrl}/sep38"`,
          ...(o.sep
            ? [
                `TRANSFER_SERVER="${o.baseUrl}/sep6"`,
                `TRANSFER_SERVER_SEP0024="${o.baseUrl}/sep24"`,
                `DIRECT_PAYMENT_SERVER="${o.baseUrl}/sep31"`,
                `KYC_SERVER="${o.baseUrl}/kyc"`,
              ]
            : []),
          `ACCOUNTS=["${o.anchorAccount}"]`,
          "",
          "[DOCUMENTATION]",
          `ORG_NAME="Payline (sandbox anchor, Stellar testnet)"`,
          `ORG_URL="https://payline.r3ta.xyz"`,
          `ORG_DESCRIPTION="Testnet-only anchor: USDC in, naira out to Nigerian bank accounts through a provider sandbox. No real money moves."`,
          "",
          "[[CURRENCIES]]",
          `code="USDC"`,
          `issuer="${o.usdcIssuer}"`,
          `status="test"`,
          `is_asset_anchored=false`,
          `anchor_asset_type="fiat"`,
          `anchor_asset="USD"`,
          `display_decimals=2`,
          `desc="Circle's testnet USDC. Withdraw it as naira to any Nigerian bank account."`,
          "",
        ].join("\n"),
      ),
  );

  // SEP-10
  app.get<{ Querystring: { account: string } }>(
    "/auth",
    { schema: { querystring: { type: "object", required: ["account"], properties: { account: { type: "string" } } } } },
    (request) => ({ transaction: challengeStep(() => o.sep10.challenge(request.query.account)), network_passphrase: o.networkPassphrase }),
  );
  app.post<{ Body: { transaction: string } }>(
    "/auth",
    { schema: { body: { type: "object", required: ["transaction"], properties: { transaction: { type: "string", maxLength: 8192 } } } } },
    async (request) => ({ token: await challengeStepAsync(() => o.sep10.token(request.body.transaction)) }),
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
      // Naira cannot be sold to this anchor, and USDC cannot be bought: nothing to offer.
      if (q.sell_asset === ids.ngn) return { buy_assets: [] };
      if (q.buy_asset === ids.usdc) return { sell_assets: [] };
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
      const reference = await o.referenceRate();
      const price = priceAmount(quoteAmount(q.buy_amount, q.sell_amount), { referenceRate: reference.rate, spreadBps: o.spreadBps, feeBps: o.feeBps });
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
    payline_bank_code?: string;
    payline_account_number?: string;
  }
  app.post<{ Body: QuoteBody }>(
    "/sep38/quote",
    {
      schema: {
        body: {
          type: "object",
          required: ["sell_asset", "buy_asset", "context"],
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
      const amount = quoteAmount(b.buy_amount, b.sell_amount);
      // Without Payline's bank fields the quote is a plain SEP-38 price: SEP-6 and SEP-31 name the bank account later.
      if (b.payline_bank_code === undefined && b.payline_account_number === undefined) {
        const unbound = await o.quotes.createUnboundQuote({ amount, account, context: b.context === "sep31" ? "sep31" : "sep6" });
        return reply.status(201).send(unboundQuoteBody(unbound, ids));
      }
      if (b.payline_bank_code === undefined || b.payline_account_number === undefined) {
        throw new HttpError(400, "invalid_request", "send both payline_bank_code and payline_account_number, or neither");
      }
      // Payline's extension: the quote names the account holder, so it is for Payline's API only.
      if (!apiClients.has(account)) throw new HttpError(403, "forbidden", "payline_bank_code and payline_account_number are for Payline's API only; use SEP-12 for the bank account");
      await beforeBankCall(request, account);
      const fixed = "buyKobo" in amount ? { amountKobo: amount.buyKobo } : { sellUsdc: amount.sellUsdc };
      const quote = await o.quotes.createQuote({ ...fixed, bankCode: b.payline_bank_code, accountNumber: b.payline_account_number, account });
      return reply.status(201).send(quoteBody(quote, ids));
    },
  );

  app.get<{ Params: { id: string } }>("/sep38/quote/:id", async (request) => {
    const account = await authed(request);
    if (request.params.id.startsWith("sq_")) {
      const unbound = await o.quotes.unboundQuote(request.params.id, account);
      if (!unbound) throw new HttpError(404, "quote_not_found", "quote not found");
      return unboundQuoteBody(unbound, ids);
    }
    return quoteBody(await ownQuote(request.params.id, account), ids);
  });

  if (o.sep) {
    registerSepRoutes(app, {
      customers: o.sep.customers,
      transactions: o.sep.transactions,
      quotes: o.quotes,
      authed,
      beforeBankCall,
      referenceRate: o.referenceRate,
      usdcIssuer: o.usdcIssuer,
      anchorAccount: o.anchorAccount,
      baseUrl: o.baseUrl,
      spreadBps: o.spreadBps,
      feeBps: o.feeBps,
    });
  }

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
      const account = await apiClient(request);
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
    const account = await apiClient(request);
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
      const account = await apiClient(request);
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
    const account = await apiClient(request);
    const owned = await ownPayout(request.params.id, account);
    await disarmPayout(o.db, owned.id);
    const now = await ownPayout(owned.id, account);
    return payoutBody(now, await ownQuote(now.quoteId, account));
  });

  // Payroll (Payline). Bank accounts appear on-chain only as bank_ref, an HMAC this anchor computes.
  app.post<{ Body: { bank_code: string; account_number: string } }>(
    "/bank-accounts",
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
      const account = await apiClient(request);
      await beforeBankCall(request, account);
      return bankAccountBody(await o.quotes.registerBankAccount({ bankCode: request.body.bank_code, accountNumber: request.body.account_number, account }));
    },
  );

  app.get<{ Params: { ref: string } }>("/bank-accounts/:ref", async (request) => {
    const account = await apiClient(request);
    const found = await o.quotes.bankAccount(bankRefParam(request.params.ref), account);
    if (!found) throw new HttpError(404, "unknown_bank_account", "bank account not found");
    return bankAccountBody(found);
  });

  app.post<{ Body: { sell_asset: string; sell_amount: string; bank_ref: string } }>(
    "/payroll/quotes",
    {
      schema: {
        body: {
          type: "object",
          required: ["sell_asset", "sell_amount", "bank_ref"],
          additionalProperties: false,
          properties: { sell_asset: { type: "string" }, sell_amount: { type: "string", maxLength: 40 }, bank_ref: { type: "string", pattern: "^[0-9a-f]{64}$" } },
        },
      },
    },
    async (request, reply) => {
      const account = await apiClient(request);
      if (request.body.sell_asset !== ids.usdc) throw new HttpError(400, "unsupported_pair", `this anchor sells ${ids.ngn} for ${ids.usdc}`);
      const quote = await o.quotes.createPayrollQuote({ sellUsdc: parseUsdc(request.body.sell_amount), bankRef: bankRefParam(request.body.bank_ref), account });
      return reply.status(201).send(payrollQuoteBody(quote, ids));
    },
  );

  app.post<{ Body: { run_id: string; chunk: number; legs: { payee_id: number; quote_id: string }[] } }>(
    "/payroll/legs",
    {
      schema: {
        body: {
          type: "object",
          required: ["run_id", "chunk", "legs"],
          additionalProperties: false,
          properties: {
            run_id: { type: "string", pattern: "^[0-9]{1,20}$" },
            chunk: { type: "integer", minimum: 0 },
            legs: {
              type: "array",
              minItems: 1,
              maxItems: 50,
              items: {
                type: "object",
                required: ["payee_id", "quote_id"],
                additionalProperties: false,
                properties: { payee_id: { type: "integer", minimum: 1 }, quote_id: { type: "string", maxLength: 64 } },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const account = await apiClient(request);
      const b = request.body;
      const legs = await registerPayrollLegs(o.db, {
        runId: BigInt(b.run_id),
        chunk: b.chunk,
        account,
        legs: b.legs.map((l) => ({ payeeId: l.payee_id, quoteId: l.quote_id })),
      });
      return { legs: legs.map(legBody) };
    },
  );

  app.get<{ Params: { runId: string } }>("/payroll/runs/:runId", async (request) => {
    const account = await apiClient(request);
    if (!/^[0-9]{1,20}$/.test(request.params.runId)) throw new HttpError(400, "invalid_request", "run id must be digits");
    return { run_id: request.params.runId, legs: (await legsOfRun(o.db, account, BigInt(request.params.runId))).map(legBody) };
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

  /** SEP-38: exactly one of buy_amount (naira received) or sell_amount (USDC sent, fee included). */
  function quoteAmount(buy: string | undefined, sell: string | undefined): QuoteAmount {
    if ((buy === undefined) === (sell === undefined)) throw new HttpError(400, "invalid_amount", "send exactly one of buy_amount or sell_amount");
    return buy !== undefined ? { buyKobo: parseNgn(buy) } : { sellUsdc: parseUsdc(sell ?? "") };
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

function bankRefParam(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new HttpError(400, "invalid_request", "bank_ref must be 64 lowercase hex characters");
  return Buffer.from(hex, "hex");
}

export function bankAccountBody(b: BankAccountRow) {
  return {
    bank_ref: b.bankRef.toString("hex"),
    bank_code: b.bankCode,
    bank_name: b.bankName,
    account_number: maskAccount(b.accountNumber),
    account_name: b.accountName,
    checked_at: b.checkedAt.toISOString(),
  };
}

/** A payroll quote: an exact USDC naira leg sold for naira. No fee: the contract charges it on gross pay. */
export function payrollQuoteBody(quote: QuoteRow, ids: { usdc: string; ngn: string }) {
  return {
    id: quote.id,
    kind: quote.kind,
    expires_at: quote.expiresAt.toISOString(),
    sell_asset: ids.usdc,
    sell_amount: formatUnits(quote.payUsdc, USDC_DECIMALS, USDC_DECIMALS),
    buy_asset: ids.ngn,
    buy_amount: formatUnits(quote.amountKobo, NGN_DECIMALS, NGN_DECIMALS),
    bank_ref: quote.bankRef.toString("hex"),
    payline_bank: { code: quote.bankCode, name: quote.bankName, account_number: maskAccount(quote.accountNumber), account_name: quote.accountName },
    payline_rates: {
      executed_rate: formatUnits(quote.executedRate, 7, 7),
      reference_rate: formatUnits(quote.referenceRate, 7, 7),
      reference_date: quote.referenceDate,
      reference_source: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
      reference_sha256: quote.referenceSha256,
      gap_bps: quote.gapBps,
      spread_bps: quote.spreadBps,
    },
  };
}

export function legBody(leg: PayrollLegRow) {
  return {
    id: leg.id,
    run_id: leg.runId.toString(),
    chunk: leg.chunk,
    payee_id: leg.payeeId,
    quote_id: leg.quoteId,
    status: leg.status,
    usdc_wallet: leg.usdcWallet,
    receipt_ledger: leg.receiptLedger,
    bank: { provider: leg.bankProvider, status: leg.bankStatus, transfer_id: leg.bankTransferId, reference: leg.bankReference },
    refund_tx: leg.refundTx,
    failure: leg.failure,
    created_at: leg.createdAt.toISOString(),
    updated_at: leg.updatedAt.toISOString(),
  };
}
