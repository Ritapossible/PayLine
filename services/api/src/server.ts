import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { Sep10Error, type Sep10 } from "@payline/stellar";
import { getMe, linkIdentity, renameOrganization, type Me } from "./accounts.js";
import type { Authenticator } from "./auth.js";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, parseNgn, parseUsdc } from "@payline/shared";
import { createKey, listKeys, revokeKey, updateKeyLimits, type ApiKey, type KeyLimits } from "./keys.js";
import { registerFundingRoutes } from "./routes-funding.js";
import type { FundingService } from "./funding.js";
import { registerPasskeyRoutes } from "./routes-passkey.js";
import { registerFaucetRoutes } from "./routes-faucet.js";
import { registerInviteRoutes } from "./routes-invites.js";
import { EmailInviteService } from "./email-invites.js";
import type { FaucetService } from "./faucet.js";
import type { PasskeyWalletService } from "./passkey-wallets.js";
import type { DemoPayrollService } from "./demo-payroll.js";
import { registerDemoRoutes } from "./routes-demo.js";
import { registerPayrollRoutes } from "./routes-payroll.js";
import type { PayrollService } from "./payroll.js";
import { registerPayoutRoutes, type PayoutRoutesOptions } from "./routes-payouts.js";
import { registerPublicRoutes } from "./routes-public.js";
import { registerReservesRoutes, type ReservesReader } from "./routes-reserves.js";
import { registerX402Routes } from "./routes-x402.js";
import { PgRateStore, RateLimiter } from "./rate-limit.js";
import { registerWebhookRoutes } from "./routes-webhooks.js";
import type { WebhookService } from "./webhooks.js";
import type { WorkerStatus } from "./worker.js";
import type { X402Service } from "./x402.js";

export interface ServerOptions {
  readonly db: Db;
  readonly auth: Authenticator;
  readonly sep10: Sep10;
  /** Public key that signs SEP-10 challenges (published in stellar.toml). */
  readonly signingKey: string;
  /** Which x402 facilitator settles agents' payments; shown on /health so monitoring can watch its XLM. */
  readonly x402Facilitator?: { readonly kind: "payline"; readonly account: string } | { readonly kind: "remote"; readonly url: string };
  readonly networkPassphrase: string;
  /** Public base URL, e.g. https://api.payline.r3ta.xyz. */
  readonly baseUrl: string;
  /** Browser origins allowed to call the API (the dashboard). */
  readonly corsOrigins: readonly string[];
  /** Banks, quotes and payouts; left out in tests that only cover accounts. */
  readonly payouts?: Omit<PayoutRoutesOptions, "db" | "auth" | "limiter">;
  /** The x402 endpoint for agents; needs `payouts`. */
  readonly x402?: X402Service;
  /** Payees, bank accounts and payroll runs; their routes are left out when absent. */
  readonly payroll?: PayrollService;
  /** Signed webhooks; their routes are left out when absent. */
  readonly webhooks?: WebhookService;
  /** Treasury funding over Circle CCTP; its routes are left out when absent. */
  readonly funding?: FundingService;
  /** The hosted demo payroll (POST /v1/demo/payroll); its routes are left out when absent. */
  readonly demoPayroll?: DemoPayrollService;
  /** The in-app test USDC faucet for passkey wallets, when FAUCET_SECRET is set. */
  readonly faucet?: FaucetService;
  /** Passkey wallets for email and Google sign-ins; needs `payroll`. Its routes are left out when absent. */
  readonly passkeyWallets?: PasskeyWalletService;
  /** Proof of reserves and the oracle rate, read from the contract; the route is left out when absent. */
  readonly reserves?: { readonly reader: ReservesReader; readonly contractId: string };
  /** Counts requests per caller and group; by default in Postgres, shared by every copy of the API. */
  readonly limiter?: RateLimiter;
  /** Unpaid x402 payout requests per minute across every caller (API_KEYLESS_QUOTES_PER_MINUTE). */
  readonly keylessQuotesPerMinute?: number;
  /** Trust X-Forwarded-For from a proxy in front (a hop count behind Railway and the like), so limits count real callers. */
  readonly trustProxy?: boolean | number | readonly string[];
  /** The background worker's state, reported by /health. */
  readonly worker?: WorkerStatus;
  readonly logger?: boolean;
}

export const NETWORK = "stellar:testnet";

const keyBody = (k: ApiKey) => ({
  id: k.id,
  name: k.name,
  hint: k.hint,
  created_at: k.createdAt.toISOString(),
  last_used_at: k.lastUsedAt?.toISOString() ?? null,
  revoked_at: k.revokedAt?.toISOString() ?? null,
  daily_limit_ngn: k.limits.dailyKobo === null ? null : formatUnits(k.limits.dailyKobo, NGN_DECIMALS, NGN_DECIMALS),
  daily_limit_usdc: k.limits.dailyUsdc === null ? null : formatUnits(k.limits.dailyUsdc, USDC_DECIMALS, USDC_DECIMALS),
});

/** Daily limits as the API takes them: decimal strings, null for none. */
const LIMIT_NGN = { type: ["string", "null"], pattern: "^[0-9]{1,10}(\\.[0-9]{1,2})?$" } as const;
const LIMIT_USDC = { type: ["string", "null"], pattern: "^[0-9]{1,12}(\\.[0-9]{1,7})?$" } as const;

function limitsFrom(body: { daily_limit_ngn?: string | null; daily_limit_usdc?: string | null }): Partial<KeyLimits> {
  const out: { dailyKobo?: bigint | null; dailyUsdc?: bigint | null } = {};
  if (body.daily_limit_ngn !== undefined) out.dailyKobo = body.daily_limit_ngn === null ? null : parseNgn(body.daily_limit_ngn);
  if (body.daily_limit_usdc !== undefined) out.dailyUsdc = body.daily_limit_usdc === null ? null : parseUsdc(body.daily_limit_usdc);
  if (out.dailyKobo === 0n || out.dailyUsdc === 0n) throw new ApiError("invalid_request", "a daily limit must be above zero; send null for no limit");
  return out;
}

const meBody = (me: Me) => ({
  id: me.userId,
  created_at: me.createdAt.toISOString(),
  sign_in_methods: me.identities.map((i) => ({ provider: i.provider, subject: i.subject, linked_at: i.createdAt.toISOString() })),
  organization: me.organization,
  email: me.email,
});

const name = (max: number) => ({ type: "string", minLength: 1, maxLength: max, pattern: "\\S" }) as const;

const ROUTES = new WeakMap<FastifyInstance, { method: string; url: string }[]>();

/** Every route the server registered (HEAD routes left out), so a test can hold them against openapi.yaml. */
export function registeredRoutes(app: FastifyInstance): readonly { method: string; url: string }[] {
  return ROUTES.get(app) ?? [];
}

/**
 * Fastify's own `trustProxy: <number>` trusts nothing, so a hop count becomes a
 * function: the socket peer and the next hops - 1 addresses are proxies, and the
 * address before them is the caller. Only for a service that can be reached
 * solely through those proxies, as behind Railway's.
 */
export function fastifyTrustProxy(trust: boolean | number | readonly string[] = false): NonNullable<FastifyServerOptions["trustProxy"]> {
  if (typeof trust === "number") return (_address: string, hop: number) => hop < trust;
  return typeof trust === "object" ? [...trust] : trust;
}

export function buildServer(o: ServerOptions): FastifyInstance {
  const trustProxy = fastifyTrustProxy(o.trustProxy);
  const app = Fastify({
    logger: o.logger ?? false,
    bodyLimit: 64 * 1024,
    trustProxy,
    // Unknown fields are refused, not silently dropped: a typo in a payout request must fail loudly.
    ajv: { customOptions: { removeAdditional: false } },
  });
  const origins = new Set(o.corsOrigins);
  const routes: { method: string; url: string }[] = [];
  ROUTES.set(app, routes);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) if (method !== "HEAD") routes.push({ method, url: route.url });
  });

  // CORS for the dashboard only: listed origins, bearer tokens (no cookies), so no CSRF surface.
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && origins.has(origin)) {
      reply
        .header("access-control-allow-origin", origin)
        .header("vary", "Origin")
        .header("access-control-expose-headers", "payment-required, payment-response, idempotent-replayed");
      if (request.method === "OPTIONS") {
        return reply
          .header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE")
          .header("access-control-allow-headers", "authorization, content-type, idempotency-key, payment-signature, x-payment")
          .header("access-control-max-age", "600")
          .status(204)
          .send();
      }
    }
  });

  // Every JSON object says which network it is about (API.md).
  app.addHook("preSerialization", async (_request, _reply, payload) =>
    payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload, network: NETWORK } : payload,
  );

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      if (error.retryAfterSeconds !== null) void reply.header("retry-after", String(error.retryAfterSeconds));
      return reply.status(error.status).send({ code: error.code, message: error.message });
    }
    if (error instanceof Sep10Error) return reply.status(401).send({ code: "unauthorized", message: error.message });
    const fastifyError = error as { validation?: unknown; statusCode?: number; message?: string };
    if (fastifyError.validation || fastifyError.statusCode === 400 || fastifyError.statusCode === 415) {
      return reply.status(400).send({ code: "invalid_request", message: fastifyError.message ?? "invalid request" });
    }
    if (fastifyError.statusCode === 413) return reply.status(413).send({ code: "invalid_request", message: "request body too large" });
    app.log.error(error);
    return reply.status(500).send({ code: "internal", message: "internal error" });
  });
  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ code: "not_found", message: "no such endpoint" }));

  // Liveness for the host: the database answers (503 when it does not), and on the copy that runs
  // the worker, when each of its loops last finished a pass.
  app.get("/health", async (_request, reply) => {
    let dbUp = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        o.db.query("select 1"),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("database check timed out")), 2_000);
        }),
      ]);
      dbUp = true;
    } catch (error) {
      app.log.warn({ err: error }, "health: database check failed");
    } finally {
      clearTimeout(timer);
    }
    const w = o.worker?.snapshot();
    const worker = w
      ? {
          leader: w.leader,
          leader_since: w.leaderSince?.toISOString() ?? null,
          loops: Object.fromEntries(
            Object.entries(w.loops).map(([name, l]) => [
              name,
              {
                passes: l.passes,
                last_started_at: l.lastStartedAt?.toISOString() ?? null,
                last_ok_at: l.lastOkAt?.toISOString() ?? null,
                last_error_at: l.lastErrorAt?.toISOString() ?? null,
                // Anyone can read /health: the error's own text (hosts, queries, upstream answers) stays in the logs.
                last_error: l.lastError === null ? null : "failed",
              },
            ]),
          ),
        }
      : null;
    return reply.status(dbUp ? 200 : 503).send({ ok: dbUp, database: dbUp ? "up" : "down", worker, ...(o.x402Facilitator ? { x402_facilitator: o.x402Facilitator } : {}), ...(o.faucet ? { faucet: o.faucet.account } : {}), private_receipts: !!o.payouts?.privateProofs });
  });

  app.get("/.well-known/stellar.toml", (_request, reply) =>
    reply
      .type("text/plain")
      .send([`NETWORK_PASSPHRASE="${o.networkPassphrase}"`, `SIGNING_KEY="${o.signingKey}"`, `WEB_AUTH_ENDPOINT="${o.baseUrl}/v1/auth/stellar"`, ""].join("\n")),
  );

  const limiter =
    o.limiter ?? new RateLimiter({ store: new PgRateStore(o.db), ...(o.keylessQuotesPerMinute === undefined ? {} : { limits: { x402_all: o.keylessQuotesPerMinute } }) });

  // Stellar sign-in (SEP-10): GET a challenge for an account, sign it, POST it back for a token.
  // Limited per caller IP: a sign-in creates an organization, and every new organization gets fresh limits.
  app.get<{ Querystring: { account: string } }>(
    "/v1/auth/stellar",
    { schema: { querystring: { type: "object", required: ["account"], properties: { account: { type: "string", maxLength: 56 } } } } },
    async (request) => {
      await limiter.hitIp("auth", request.ip);
      try {
        return { transaction: o.sep10.challenge(request.query.account), network_passphrase: o.networkPassphrase };
      } catch (error) {
        if (error instanceof Sep10Error) throw new ApiError("invalid_request", error.message);
        throw error;
      }
    },
  );
  app.post<{ Body: { transaction: string } }>(
    "/v1/auth/stellar",
    { schema: { body: { type: "object", required: ["transaction"], properties: { transaction: { type: "string", maxLength: 8192 } } } } },
    async (request) => {
      await limiter.hitIp("auth", request.ip);
      return { token: await o.sep10.token(request.body.transaction) };
    },
  );

  app.get("/v1/auth/methods", () => ({ privy: o.auth.privyEnabled, stellar: true, passkey_wallet: Boolean(o.passkeyWallets && o.payroll) }));

  // Sign-out ends the session on the server too: the token stops working at once, on every copy of the API.
  app.post("/v1/me/sign-out", async (request, reply) => {
    await o.auth.signOut(request.headers.authorization);
    return reply.status(204).send();
  });
  app.post("/v1/me/sign-out-everywhere", async (request, reply) => {
    await o.auth.signOutEverywhere(request.headers.authorization);
    return reply.status(204).send();
  });

  app.get("/v1/me", async (request) => meBody(await getMe(o.db, await o.auth.session(request.headers.authorization))));

  // What each wallet of the signed-in person holds on testnet: their Stellar sign-in account and their passkey wallet.
  app.get("/v1/me/balances", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    await limiter.hit("read_balances", session.userId);
    const me = await getMe(o.db, session);
    // A passkey wallet is also the account's Stellar identity, so collect addresses once; C... is a contract wallet.
    const addresses = new Set(me.identities.filter((i) => i.provider === "stellar").map((i) => i.subject));
    const passkey = o.passkeyWallets ? await o.passkeyWallets.get(session) : null;
    if (passkey) addresses.add(passkey.contractId);
    const wallets = [...addresses].map((address) => ({ address, kind: address.startsWith("C") ? ("passkey_wallet" as const) : ("stellar_account" as const) }));
    if (!o.payroll || wallets.length === 0) return { wallets: [] };
    const payroll = o.payroll;
    const amount = (units: bigint | null) => (units === null ? null : formatUnits(units, USDC_DECIMALS, USDC_DECIMALS));
    return {
      wallets: await Promise.all(
        wallets.map(async (w) => {
          const held = await payroll.holdings(w.address);
          return {
            address: w.address,
            kind: w.kind,
            usdc: amount(held.usdc),
            xlm: amount(held.xlm),
            url: `https://stellar.expert/explorer/testnet/${w.kind === "passkey_wallet" ? "contract" : "account"}/${w.address}`,
          };
        }),
      ),
    };
  });

  // Add the other sign-in method: send its token while signed in with the first.
  app.post<{ Body: { token: string } }>(
    "/v1/me/sign-in-methods",
    { schema: { body: { type: "object", required: ["token"], properties: { token: { type: "string", maxLength: 8192 } } } } },
    async (request) => {
      await limiter.hitIp("auth", request.ip);
      const session = await o.auth.session(request.headers.authorization);
      await linkIdentity(o.db, session.userId, await o.auth.identity(request.body.token));
      return meBody(await getMe(o.db, session));
    },
  );

  app.patch<{ Body: { name: string } }>(
    "/v1/organization",
    { schema: { body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: name(100) } } } },
    async (request) => {
      const session = await o.auth.session(request.headers.authorization);
      await renameOrganization(o.db, session, request.body.name.trim());
      return meBody(await getMe(o.db, session));
    },
  );

  app.get("/v1/api-keys", async (request) => ({ data: (await listKeys(o.db, await o.auth.session(request.headers.authorization))).map(keyBody) }));

  app.post<{ Body: { name: string; daily_limit_ngn?: string | null; daily_limit_usdc?: string | null } }>(
    "/v1/api-keys",
    {
      schema: {
        body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: name(60), daily_limit_ngn: LIMIT_NGN, daily_limit_usdc: LIMIT_USDC } },
      },
    },
    async (request, reply) => {
      const session = await o.auth.session(request.headers.authorization);
      const limits = limitsFrom(request.body);
      const { key, secret } = await createKey(o.db, session, request.body.name.trim(), { dailyKobo: limits.dailyKobo ?? null, dailyUsdc: limits.dailyUsdc ?? null });
      return reply.status(201).send({ ...keyBody(key), secret });
    },
  );

  // The owner sets or clears a key's daily limits; enforced on every payout made with the key.
  app.patch<{ Params: { id: string }; Body: { daily_limit_ngn?: string | null; daily_limit_usdc?: string | null } }>(
    "/v1/api-keys/:id",
    {
      schema: {
        body: { type: "object", additionalProperties: false, minProperties: 1, properties: { daily_limit_ngn: LIMIT_NGN, daily_limit_usdc: LIMIT_USDC } },
      },
    },
    async (request) => keyBody(await updateKeyLimits(o.db, await o.auth.session(request.headers.authorization), request.params.id, limitsFrom(request.body))),
  );

  app.delete<{ Params: { id: string } }>("/v1/api-keys/:id", async (request) =>
    keyBody(await revokeKey(o.db, await o.auth.session(request.headers.authorization), request.params.id)),
  );

  if (o.payouts) {
    registerPayoutRoutes(app, { ...o.payouts, db: o.db, auth: o.auth, limiter });
    registerPublicRoutes(app, { banks: o.payouts.banks, payouts: o.payouts.payouts, limiter });
  }
  if (o.reserves) registerReservesRoutes(app, { ...o.reserves, limiter });
  if (o.demoPayroll) registerDemoRoutes(app, { demo: o.demoPayroll, limiter });
  if (o.payroll) registerPayrollRoutes(app, { db: o.db, auth: o.auth, payroll: o.payroll, limiter, ...(o.payouts ? { contractId: o.payouts.contractId } : {}) });
  if (o.passkeyWallets && o.payroll) {
    registerPasskeyRoutes(app, { auth: o.auth, wallets: o.passkeyWallets, payroll: o.payroll, limiter, ...(o.payouts ? { payouts: o.payouts.payouts } : {}) });
  }
  if (o.faucet) registerFaucetRoutes(app, { auth: o.auth, faucet: o.faucet, limiter });
  registerInviteRoutes(app, {
    db: o.db,
    auth: o.auth,
    invites: new EmailInviteService({ db: o.db, ...(o.payroll ? { payroll: o.payroll } : {}) }),
    limiter,
    networkPassphrase: o.payroll?.networkPassphrase ?? o.networkPassphrase,
    me: async (authorization) => meBody(await getMe(o.db, await o.auth.session(authorization))),
  });
  if (o.webhooks) registerWebhookRoutes(app, { auth: o.auth, webhooks: o.webhooks });
  if (o.funding) registerFundingRoutes(app, { auth: o.auth, funding: o.funding });
  if (o.payouts && o.x402) registerX402Routes(app, { x402: o.x402, payouts: o.payouts.payouts, contractId: o.payouts.contractId, receipts: o.payouts.receipts, limiter });

  return app;
}
