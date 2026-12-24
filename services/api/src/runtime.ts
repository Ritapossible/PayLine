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
import { PgRateStore } from "./rate-limit.js";
import { LocalFacilitator } from "./local-facilitator.js";
import { Authenticator } from "./auth.js";
import { Banks } from "./banks.js";
import { ConfigError, type ApiConfig } from "./config.js";
import { DemoPayrollService } from "./demo-payroll.js";
import { FaucetService } from "./faucet.js";
import { createDb, LOCK_RELAYER, withAdvisoryLock, type Db } from "./db.js";
import { FundingService, fundingDestination } from "./funding.js";
import { PayoutService } from "./payouts.js";
import { RelayerBudget } from "./relayer-budget.js";
import { PayrollService } from "./payroll.js";
import { PasskeyWalletService } from "./passkey-wallets.js";
import { ContractRefused, RpcRegistry, requireCurrentRegistry, type Registry } from "./registry.js";
import { PrivyVerifier } from "./privy.js";
import { buildServer } from "./server.js";
import { WebhookService } from "./webhooks.js";
import type { WorkerStatus } from "./worker.js";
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
  /** Refuses (throws) when PAYLINE_CONTRACT_ID is an older payline_registry than this API needs, or the demo payroll key could do more than pay. */
  checkRegistry(): Promise<void>;
  http(logger: boolean): FastifyInstance;
}

/**
 * Runs `init` on first use and keeps its success. A failure is remembered for
 * `retryAfterMs`, so a dependency that is down is not asked again on every
 * request, and then tried again.
 */
export function lazyInit(init: () => Promise<void>, retryAfterMs: number, now: () => number = Date.now): () => Promise<void> {
  let done = false;
  let running: Promise<void> | null = null;
  let failed: { at: number; error: unknown } | null = null;
  return () => {
    if (done) return Promise.resolve();
    if (running) return running;
    if (failed && now() - failed.at < retryAfterMs) return Promise.reject(failed.error);
    running = init().then(
      () => {
        done = true;
        failed = null;
        running = null;
      },
      (error: unknown) => {
        failed = { at: now(), error };
        running = null;
        throw error;
      },
    );
    return running;
  };
}

export interface RuntimeOptions {
  /** The worker's state, reported by /health. */
  readonly worker?: WorkerStatus;
  readonly log?: (message: string) => void;
}

export async function createRuntime(config: ApiConfig, options: RuntimeOptions = {}): Promise<Runtime> {
  const log = options.log ?? ((message: string) => console.log(`${new Date().toISOString()} ${message}`));
  const db = createDb(config.databaseUrl, { connectTimeoutMs: config.dbConnectTimeoutMs, statementTimeoutMs: config.dbStatementTimeoutMs });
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

  // The anchor's stellar.toml is read at the first call that needs it, not at start: the API
  // starts and serves while the anchor is down, and anchor calls answer anchor_unavailable meanwhile.
  const anchor = new AnchorClient({
    baseUrl: config.anchorUrl,
    key: config.anchorClientKey,
    networkPassphrase: Networks.TESTNET,
    discover: () => discoverAnchor(config.anchorUrl),
    usdcAsset: `stellar:USDC:${config.usdcIssuer}`,
  });
  const payouts = new PayoutService({ db, anchor, contractId: config.contractId });
  const banks = new Banks(new NombaRail());
  const chainReceipts = new RpcReceiptReader({ rpcUrl: config.rpcUrl, contractId: config.contractId });
  const receipts = new CachedReceiptReader(chainReceipts);
  // Proofs read the tree straight from the chain, since a cached path would point at an old root.
  const privateProofs = config.proofSecret ? { tree: chainReceipts, prover: new SnarkjsProver(), secretKey: config.proofSecret } : undefined;

  // Likewise the x402 facilitator: x402 routes answer 503 x402_unavailable until it has been reached once.
  // With X402_FACILITATOR_SECRET, PayLine settles payments itself (see local-facilitator.ts); otherwise at FACILITATOR_URL.
  const localFacilitator = config.localFacilitator ? new LocalFacilitator(config.localFacilitator, { rpcUrl: config.rpcUrl, store: new PgRateStore(db) }) : undefined;
  const facilitatorName = localFacilitator ? `PayLine's own (${localFacilitator.address})` : config.facilitatorUrl;
  const resourceServer = new x402ResourceServer(localFacilitator ?? new HTTPFacilitatorClient({ url: config.facilitatorUrl })).register(
    X402_NETWORK,
    new ExactStellarScheme(),
  );
  const facilitatorReady = lazyInit(async () => {
    try {
      await resourceServer.initialize();
      if (!resourceServer.getSupportedKind(2, X402_NETWORK, "exact")) throw new Error(`it does not support exact payments on ${X402_NETWORK}`);
    } catch (error) {
      log(`x402 facilitator ${facilitatorName} not ready: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }, 10_000);
  facilitatorReady().then(
    () => log(`x402 facilitator ${facilitatorName} ready`),
    () => undefined,
  );
  const x402 = new X402Service({
    db,
    payouts,
    server: resourceServer,
    ready: facilitatorReady,
    usdcContract: new Asset("USDC", config.usdcIssuer).contractId(Networks.TESTNET),
    limits: { perPaymentKobo: config.agentCapPerPaymentKobo, perDayKobo: config.agentCapPerDayKobo },
    accountRefSecret: config.accountRefSecret,
    resourceUrl: `${config.baseUrl}/v1/x402/payouts`,
    log,
  });

  const registry = new RpcRegistry({
    rpcUrl: config.rpcUrl,
    contractId: config.contractId,
    ...(config.passkey
      ? {
          relayer: config.passkey.relayer,
          relayerLock: <T>(work: () => Promise<T>) => withAdvisoryLock(db, LOCK_RELAYER, work),
          relayerMaxFeeStroops: config.passkey.maxFeeStroopsPerCall,
        }
      : {}),
  });
  const relayerBudget = config.passkey
    ? new RelayerBudget({
        db,
        limits: {
          perUserDailyStroops: config.passkey.dailyFeeStroopsPerUser,
          totalDailyStroops: config.passkey.totalDailyFeeStroops,
          walletsPerIpDaily: config.passkey.walletsPerIpDaily,
        },
      })
    : undefined;
  const payroll = new PayrollService({
    db,
    registry,
    receipts,
    anchor,
    referenceRate: cachedRate(() => fetchCbnUsdRate(), 10 * 60_000),
    ...(relayerBudget ? { relayerBudget } : {}),
    log,
  });

  const passkeyWallets = config.passkey
    ? new PasskeyWalletService({
        db,
        chain: registry,
        ...(relayerBudget ? { budget: relayerBudget } : {}),
        config: config.passkey,
        registryContractId: config.contractId,
        usdcIssuer: config.usdcIssuer,
        allowedOrigin: passkeyOrigins(config.corsOrigins),
        log,
      })
    : undefined;

  const faucet = config.faucet
    ? new FaucetService({
        db,
        signer: config.faucet.signer,
        usdc: new Asset("USDC", config.usdcIssuer).contractId(Networks.TESTNET),
        limits: { perClaim: config.faucet.perClaim, perDay: config.faucet.perDay },
      })
    : undefined;
  if (faucet) log(`test USDC faucet for passkey wallets: ${faucet.account}`);

  const demoPayroll = config.demoPayroll
    ? new DemoPayrollService({ db, payroll, contractId: config.contractId, networkPassphrase: Networks.TESTNET, ...config.demoPayroll })
    : undefined;

  const webhooks = new WebhookService({ db, secretKey: config.webhookSecret, allowPrivate: config.webhookAllowPrivate });

  const funding = config.cctp
    ? new FundingService({
        db,
        treasuryFor: fundingDestination({
      employerTreasury: (session) => payroll.payrollAccount(session),
      ...(passkeyWallets ? { passkeyWallet: async (session) => (await passkeyWallets.get(session))?.contractId ?? null } : {}),
    }),
        attestations: new IrisClient({ baseUrl: config.cctp.irisUrl }),
        receiver: new RpcStellarReceiver({ rpcUrl: config.rpcUrl, relayer: config.cctp.relayer }),
        canHoldUsdc: async (account) => {
          try {
            await registry.balance(account);
            return true;
          } catch (error) {
            if (error instanceof ContractRefused) return false; // no account yet, or no USDC trustline
            throw error;
          }
        },
        maxFeeUnits: config.cctp.maxFeeUnits,
        minFinality: config.cctp.minFinality,
        log,
      })
    : undefined;

  return {
    db,
    payouts,
    webhooks,
    payroll,
    ...(funding ? { funding } : {}),
    checkRegistry: async () => {
      await requireCurrentRegistry(registry, log);
      if (config.demoPayroll) await requireDemoTreasury(registry, config.demoPayroll.treasury.publicKey());
    },
    http: (logger) =>
      buildServer({
        db,
        auth,
        sep10,
        signingKey: config.sep10SigningKey.publicKey(),
        x402Facilitator: localFacilitator ? { kind: "payline", account: localFacilitator.address } : { kind: "remote", url: config.facilitatorUrl },
        networkPassphrase: Networks.TESTNET,
        baseUrl: config.baseUrl,
        corsOrigins: config.corsOrigins,
        trustProxy: config.trustProxy,
        keylessQuotesPerMinute: config.keylessQuotesPerMinute,
        payouts: { banks, payouts, contractId: config.contractId, receipts, ...(privateProofs ? { privateProofs } : {}) },
        x402,
        payroll,
        webhooks,
        reserves: { reader: chainReceipts, contractId: config.contractId },
        ...(funding ? { funding } : {}),
        ...(passkeyWallets ? { passkeyWallets } : {}),
        ...(faucet ? { faucet } : {}),
        ...(demoPayroll ? { demoPayroll } : {}),
        ...(options.worker ? { worker: options.worker } : {}),
        logger,
      }),
  };
}

/**
 * The demo payroll key is the demo business's own account. It must not be the
 * registry's operator (admin), which can set the bank-proof gate; the API signs
 * nothing with it but run_payroll. Refuses to start otherwise.
 */
export async function requireDemoTreasury(registry: Pick<Registry, "config">, account: string): Promise<void> {
  const config = await registry.config();
  if (config.admin === account) {
    throw new ConfigError("API_DEMO_PAYROLL_SECRET is also the registry's operator (admin); deploy the hosted registry with a separate admin (REGISTRY_ADMIN_SECRET) before turning the demo payroll on");
  }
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
