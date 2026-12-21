import { Asset, Horizon, Networks, StrKey } from "@stellar/stellar-sdk";
import { HTTPFacilitatorClient } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { NombaRail } from "@payline/bank-rail";
import { IrisClient, RpcStellarReceiver } from "@payline/chains";
import { HORIZON_URL, Sep10, type ClaimChallenge } from "@payline/stellar";
import { fetchCbnUsdRate, type ReferenceRate } from "@payline/shared";
import { SnarkjsProver } from "@payline/zk/snarkjs";
import type { FastifyInstance } from "fastify";
import { AnchorClient } from "./anchor.js";
import { CachedReceiptReader, RpcReceiptReader } from "./chain-receipts.js";
import { Authenticator } from "./auth.js";
import { Banks } from "./banks.js";
import type { ApiConfig } from "./config.js";
import { createDb, type Db } from "./db.js";
import { FundingService } from "./funding.js";
import { PayoutService } from "./payouts.js";
import { PayrollService } from "./payroll.js";
import { PasskeyWalletService } from "./passkey-wallets.js";
import { RpcRegistry } from "./registry.js";
import { PrivyVerifier } from "./privy.js";
import { buildServer } from "./server.js";
import { WebhookService } from "./webhooks.js";
import { X402_NETWORK, X402Service } from "./x402.js";

/** Single-use SEP-10 challenges, kept in `sep10_challenges`. Old rows are pruned as new ones arrive. */
export function claimChallenge(db: Db): ClaimChallenge {
  return async ({ txHash, account, expiresAt }) => {
    const used = await db.query("insert into sep10_challenges (tx_hash, account, expires_at) values ($1, $2, $3) on conflict do nothing", [
      txHash,
      account,
      expiresAt,
    ]);
    await db.query("delete from sep10_challenges where expires_at < now() - interval '1 hour'");
    return used.rowCount === 1;
  };
}

/**
 * Reads an anchor's stellar.toml (SEP-1) for the key that signs its SEP-10
 * challenges and checks it runs on testnet.
 */
export async function discoverAnchor(baseUrl: string): Promise<{ signingKey: string; homeDomain: string }> {
  const res = await fetch(`${baseUrl}/.well-known/stellar.toml`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`anchor stellar.toml answered ${res.status}`);
  const toml = await res.text();
  const value = (key: string) => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m").exec(toml)?.[1];
  const signingKey = value("SIGNING_KEY");
  if (!signingKey || !StrKey.isValidEd25519PublicKey(signingKey)) throw new Error("anchor stellar.toml has no valid SIGNING_KEY");
  if (value("NETWORK_PASSPHRASE") !== Networks.TESTNET) throw new Error("anchor is not on Stellar testnet");
  return { signingKey, homeDomain: new URL(baseUrl).host };
}

export interface Runtime {
  readonly db: Db;
  readonly payouts: PayoutService;
  readonly webhooks: WebhookService;
  readonly payroll: PayrollService;
  readonly funding?: FundingService;
  http(logger: boolean): FastifyInstance;
}

export async function createRuntime(config: ApiConfig): Promise<Runtime> {
  const db = createDb(config.databaseUrl);
  const sep10 = new Sep10({
    claim: claimChallenge(db),
    horizon: new Horizon.Server(HORIZON_URL),
    signingKey: config.sep10SigningKey,
    jwtSecret: config.sessionSecret,
    homeDomain: config.homeDomain,
    webAuthDomain: config.homeDomain,
    issuer: `${config.baseUrl}/v1/auth/stellar`,
    networkPassphrase: Networks.TESTNET,
  });
  const privy = config.privyAppId ? new PrivyVerifier({ appId: config.privyAppId }) : undefined;
  const auth = new Authenticator(privy ? { db, sep10, privy } : { db, sep10 });

  const found = await discoverAnchor(config.anchorUrl);
  const anchor = new AnchorClient({
    baseUrl: config.anchorUrl,
    key: config.anchorClientKey,
    networkPassphrase: Networks.TESTNET,
    anchorSigningKey: found.signingKey,
    homeDomain: found.homeDomain,
    usdcAsset: `stellar:USDC:${config.usdcIssuer}`,
  });
  const payouts = new PayoutService({ db, anchor, contractId: config.contractId });
  const banks = new Banks(new NombaRail());
  const chainReceipts = new RpcReceiptReader({ rpcUrl: config.rpcUrl, contractId: config.contractId });
  const receipts = new CachedReceiptReader(chainReceipts);
  // Proofs read the tree straight from the chain, since a cached path would point at an old root.
  const privateProofs = config.proofSecret ? { tree: chainReceipts, prover: new SnarkjsProver(), secretKey: config.proofSecret } : undefined;

  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: config.facilitatorUrl })).register(X402_NETWORK, new ExactStellarScheme());
  await resourceServer.initialize();
  if (!resourceServer.getSupportedKind(2, X402_NETWORK, "exact")) throw new Error(`the facilitator at ${config.facilitatorUrl} does not support exact payments on ${X402_NETWORK}`);
  const x402 = new X402Service({
    db,
    payouts,
    server: resourceServer,
    usdcContract: new Asset("USDC", config.usdcIssuer).contractId(Networks.TESTNET),
    limits: { perPaymentKobo: config.agentCapPerPaymentKobo, perDayKobo: config.agentCapPerDayKobo },
    accountRefSecret: config.accountRefSecret,
    resourceUrl: `${config.baseUrl}/v1/x402/payouts`,
  });

  const registry = new RpcRegistry({ rpcUrl: config.rpcUrl, contractId: config.contractId, ...(config.passkey ? { relayer: config.passkey.relayer } : {}) });
  const payroll = new PayrollService({
    db,
    registry,
    receipts,
    anchor,
    referenceRate: cachedRate(() => fetchCbnUsdRate(), 10 * 60_000),
    log: (message) => console.log(`${new Date().toISOString()} ${message}`),
  });

  const passkeyWallets = config.passkey
    ? new PasskeyWalletService({
        db,
        chain: registry,
        config: config.passkey,
        registryContractId: config.contractId,
        usdcIssuer: config.usdcIssuer,
        allowedOrigin: passkeyOrigins(config.corsOrigins),
        log: (message) => console.log(`${new Date().toISOString()} ${message}`),
      })
    : undefined;

  const webhooks = new WebhookService({ db, secretKey: config.webhookSecret, allowPrivate: config.webhookAllowPrivate });

  const funding = config.cctp
    ? new FundingService({
        db,
        treasuryFor: async (session) => (await payroll.employer(session)).treasury,
        attestations: new IrisClient({ baseUrl: config.cctp.irisUrl }),
        receiver: new RpcStellarReceiver({ rpcUrl: config.rpcUrl, relayer: config.cctp.relayer }),
        maxFeeUnits: config.cctp.maxFeeUnits,
        minFinality: config.cctp.minFinality,
        log: (message) => console.log(`${new Date().toISOString()} ${message}`),
      })
    : undefined;

  return {
    db,
    payouts,
    webhooks,
    payroll,
    ...(funding ? { funding } : {}),
    http: (logger) =>
      buildServer({
        db,
        auth,
        sep10,
        signingKey: config.sep10SigningKey.publicKey(),
        networkPassphrase: Networks.TESTNET,
        baseUrl: config.baseUrl,
        corsOrigins: config.corsOrigins,
        trustProxy: config.trustProxy,
        payouts: { banks, payouts, contractId: config.contractId, receipts, ...(privateProofs ? { privateProofs } : {}) },
        x402,
        payroll,
        webhooks,
        reserves: { reader: chainReceipts, contractId: config.contractId },
        ...(funding ? { funding } : {}),
        ...(passkeyWallets ? { passkeyWallets } : {}),
        logger,
      }),
  };
}

/**
 * Sites a passkey may be used on when a wallet is created: the web app's
 * origins (API_CORS_ORIGINS), or localhost when none are set (development).
 */
export function passkeyOrigins(corsOrigins: readonly string[]): (origin: string) => boolean {
  if (corsOrigins.length > 0) return (origin) => corsOrigins.includes(origin);
  return (origin) => {
    try {
      const host = new URL(origin).hostname;
      return host === "localhost" || host === "127.0.0.1";
    } catch {
      return false;
    }
  };
}

/** Caches the CBN rate; concurrent callers share one fetch, and a failed fetch is not cached. */
export function cachedRate(fetchRate: () => Promise<ReferenceRate>, ttlMs: number): () => Promise<ReferenceRate> {
  let cached: { at: number; value: Promise<ReferenceRate> } | undefined;
  return () => {
    const now = Date.now();
    if (!cached || now - cached.at > ttlMs) {
      const value = fetchRate();
      cached = { at: now, value };
      value.catch(() => {
        if (cached?.value === value) cached = undefined;
      });
    }
    return cached.value;
  };
}
