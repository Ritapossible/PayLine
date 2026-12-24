// Passkey wallets for people who signed in with email or Google: see
// passkey-wallets.ts. These routes are left out unless PASSKEY_RELAYER_SECRET is set.
import type { FastifyInstance } from "fastify";
import { USDC_DECIMALS, formatUnits } from "@payline/shared";
import type { Authenticator } from "./auth.js";
import { dailyLimit, type PasskeyWallet, type PasskeyWalletService } from "./passkey-wallets.js";
import type { PayrollService } from "./payroll.js";
import type { PayoutService } from "./payouts.js";
import type { RateLimiter } from "./rate-limit.js";
import type { WalletSettings } from "./registry.js";
import { transactionBody } from "./routes-payroll.js";

export interface PasskeyRoutesOptions {
  readonly auth: Authenticator;
  readonly wallets: PasskeyWalletService;
  readonly payroll: PayrollService;
  readonly limiter: RateLimiter;
  /** Payouts this organization created; the wallet can fund one waiting for USDC. */
  readonly payouts?: Pick<PayoutService, "getPayout">;
}

/** One day of ledgers, as the wallet's window is set when it is created. */
const PER_DAY = 17_280;

export function walletBody(w: PasskeyWallet, settings?: WalletSettings) {
  return {
    contract_id: w.contractId,
    credential_id: w.credentialId,
    public_key: w.publicKey,
    webauthn_verifier: w.webauthnVerifier,
    rules: {
      account: w.rules.account,
      registry: w.rules.registry,
      usdc: w.rules.usdc,
      admin_rule: w.rules.adminRule,
      payroll_rule: w.rules.payrollRule,
      usdc_rule: w.rules.usdcRule,
    },
    // The limit caps USDC the wallet itself sends per window. It is not a cap on what anyone is paid.
    spending_limit: settings
      ? { usdc: formatUnits(settings.spendingLimit, USDC_DECIMALS, USDC_DECIMALS), period_ledgers: settings.periodLedgers, per_day: settings.periodLedgers === PER_DAY }
      : null,
    registry_current: w.registryCurrent,
    deploy_tx: w.deployTx,
    created_at: w.createdAt.toISOString(),
  };
}

const B64URL = { type: "string", minLength: 1, pattern: "^[A-Za-z0-9_-]+$" } as const;

export function registerPasskeyRoutes(app: FastifyInstance, o: PasskeyRoutesOptions): void {
  const session = (authorization: string | undefined) => o.auth.session(authorization);

  app.post("/v1/passkey-wallet/challenge", async (request) => {
    const who = await session(request.headers.authorization);
    await o.limiter.hit("passkey_wallet", who.userId);
    const { challenge, expiresAt } = await o.wallets.challenge(who);
    return { challenge, expires_at: expiresAt.toISOString() };
  });

  app.post<{
    Body: {
      credential_id: string;
      public_key: string;
      challenge: string;
      authenticator_data: string;
      client_data_json: string;
      signature: string;
      daily_limit_usdc: string;
    };
  }>(
    "/v1/passkey-wallet",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["credential_id", "public_key", "challenge", "authenticator_data", "client_data_json", "signature", "daily_limit_usdc"],
          properties: {
            credential_id: { ...B64URL, maxLength: 1400 },
            public_key: { ...B64URL, maxLength: 200 },
            challenge: { ...B64URL, maxLength: 100 },
            authenticator_data: { ...B64URL, maxLength: 2000 },
            client_data_json: { ...B64URL, maxLength: 4000 },
            signature: { ...B64URL, maxLength: 200 },
            daily_limit_usdc: { type: "string", minLength: 1, maxLength: 20 },
          },
        },
      },
    },
    async (request, reply) => {
      const who = await session(request.headers.authorization);
      await o.limiter.hit("passkey_wallet", who.userId);
      const b = request.body;
      const wallet = await o.wallets.create(who, {
        credentialId: b.credential_id,
        publicKey: b.public_key,
        challenge: b.challenge,
        authenticatorData: b.authenticator_data,
        clientDataJson: b.client_data_json,
        signature: b.signature,
        dailyLimitUsdc: b.daily_limit_usdc,
      }, request.ip);
      return reply.status(201).send(walletBody(wallet));
    },
  );

  app.get("/v1/passkey-wallet", async (request) => {
    const { wallet, settings } = await o.wallets.settings(await session(request.headers.authorization));
    return walletBody(wallet, settings);
  });

  // A new daily limit, prepared for the wallet's passkey to sign (sign_with "auth_entries").
  app.put<{ Body: { daily_limit_usdc: string } }>(
    "/v1/passkey-wallet/limit",
    {
      schema: {
        body: { type: "object", additionalProperties: false, required: ["daily_limit_usdc"], properties: { daily_limit_usdc: { type: "string", minLength: 1, maxLength: 20 } } },
      },
    },
    async (request, reply) => {
      const who = await session(request.headers.authorization);
      await o.limiter.hit("prepare", who.userId);
      const prepared = await o.payroll.prepareWalletLimit(who, dailyLimit(request.body.daily_limit_usdc));
      return reply.status(201).send(transactionBody(prepared, o.payroll.networkPassphrase));
    },
  );

  // A wallet made for an earlier PayLine registry: a payroll rule for the current one, prepared for
  // the wallet's passkey to sign (sign_with "auth_entries"). Only the owner passkey can approve it.
  app.post("/v1/passkey-wallet/registry", async (request, reply) => {
    const who = await session(request.headers.authorization);
    await o.limiter.hit("prepare", who.userId);
    const prepared = await o.payroll.prepareWalletRegistry(who);
    return reply.status(201).send(transactionBody(prepared, o.payroll.networkPassphrase));
  });

  // Funds one of the organization's payouts from the wallet: a USDC transfer of exactly the
  // payout's amount to its deposit address, prepared for the passkey to sign (sign_with
  // "auth_entries"; send it with POST /v1/transactions/{id}/submit). The relayer pays the fee.
  const payouts = o.payouts;
  if (payouts) {
    app.post<{ Params: { id: string } }>("/v1/payouts/:id/fund", async (request, reply) => {
      const who = await session(request.headers.authorization);
      await o.limiter.hit("prepare", who.userId);
      // Read fresh from the anchor: funding a payout that was just paid would only be refunded.
      const payout = await payouts.getPayout(who.organizationId, request.params.id, { maxAgeMs: 0 });
      const prepared = await o.payroll.prepareFundPayout(who, payout);
      return reply.status(201).send(transactionBody(prepared, o.payroll.networkPassphrase));
    });
  }
}
