import { DemoPayrollService, type DemoPayrollOptions } from "../src/demo-payroll.js";
import { ChainUnavailable, type ChainReceipt, type ReceiptReader } from "../src/chain-receipts.js";
import type { PrivateProofOptions } from "../src/private-receipts.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Horizon, Keypair, Networks, NotFoundError, TransactionBuilder } from "@stellar/stellar-sdk";
import { Sep10 } from "@payline/stellar";
import type { FastifyInstance } from "fastify";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { expect } from "vitest";
import { Authenticator } from "../src/auth.js";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, SCHEMA, type Db } from "../src/db.js";
import { PrivyVerifier } from "../src/privy.js";
import { claimChallenge } from "../src/runtime.js";
import { buildServer } from "../src/server.js";
import type { Bank, BankRail, ResolvedAccount, TransferResult } from "@payline/bank-rail";
import { BankRailError } from "@payline/bank-rail";
import { AnchorClient } from "../src/anchor.js";
import { Banks } from "../src/banks.js";
import { PayoutService } from "../src/payouts.js";
import { RelayerBudget, type RelayerLimits } from "../src/relayer-budget.js";
import { ANCHOR_HOME, ANCHOR_URL, FakeAnchor, USDC_ASSET, USDC_ISSUER } from "./fake-anchor.js";
import { Asset } from "@stellar/stellar-sdk";
import { x402ResourceServer } from "@x402/core/server";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { X402Service } from "../src/x402.js";
import { PUBLIC_LIMITS, RateLimiter, type LimitGroup } from "../src/rate-limit.js";
import { WebhookService } from "../src/webhooks.js";
import { PayrollService } from "../src/payroll.js";
import { FakeRegistry } from "./fake-registry.js";
import { FakeAttestations, FakeReceiver } from "./fake-cctp.js";
import { FundingService, fundingDestination } from "../src/funding.js";
import { PasskeyWalletService } from "../src/passkey-wallets.js";
import { randomBytes } from "node:crypto";
import { FaucetService, type FaucetOptions } from "../src/faucet.js";

export const USDC_SAC = new Asset("USDC", USDC_ISSUER).contractId(Networks.TESTNET);

/** Every limit group at 10,000 a minute: tests share one caller IP. A test that checks a limit sets its own. */
const GENEROUS = Object.fromEntries(Object.keys(PUBLIC_LIMITS).map((g) => [g, 10_000])) as Record<LimitGroup, number>;

/**
 * Stands in for the x402.org facilitator. The payer is whatever the test put
 * in the payload; verify and settle outcomes are set per test.
 */
export class FakeFacilitator implements FacilitatorClient {
  verifyResult: "valid" | "invalid" = "valid";
  settleResult: "success" | "failure" | "throw" = "success";
  readonly settled: string[] = [];
  verifyCalls = 0;

  getSupported(): Promise<SupportedResponse> {
    return Promise.resolve({
      kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }],
      extensions: [],
      signers: { "stellar:*": [Keypair.random().publicKey()] },
    });
  }
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    this.verifyCalls++;
    const payer = String(payload.payload["payer"]);
    if (this.verifyResult === "invalid") return Promise.resolve({ isValid: false, invalidReason: "invalid_exact_stellar_payload_wrong_amount", payer });
    if (requirements.payTo !== payload.accepted.payTo) throw new Error("verify called with mismatched requirements");
    return Promise.resolve({ isValid: true, payer });
  }
  async settle(payload: PaymentPayload): Promise<SettleResponse> {
    // Settling takes a moment, as on Stellar; concurrent retries must not settle twice.
    await new Promise((r) => setTimeout(r, 20));
    if (this.settleResult === "throw") throw new Error("facilitator timed out");
    const payer = String(payload.payload["payer"]);
    if (this.settleResult === "failure") return { success: false, errorReason: "transaction_failed", payer, transaction: "", network: "stellar:testnet" };
    const tx = `${String(this.settled.length + 1).padStart(2, "0")}${"ab".repeat(31)}`;
    this.settled.push(tx);
    return { success: true, payer, transaction: tx, network: "stellar:testnet" };
  }
}

export const CONTRACT_ID = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";

/** A bank rail with two banks and one known account, for list and name-check routes. */
export class FixedRail implements BankRail {
  readonly provider = "fixed";
  readonly canQueryStatus = false;
  down = false;
  listBanks(): Promise<readonly Bank[]> {
    if (this.down) return Promise.reject(new BankRailError("provider_unavailable", "down"));
    return Promise.resolve([
      { code: "058", name: "Guaranty Trust Bank" },
      { code: "044", name: "Access Bank" },
    ]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    if (this.down) return Promise.reject(new BankRailError("provider_unavailable", "down"));
    if (accountNumber !== "0123456789") return Promise.reject(new BankRailError("rejected", "Nomba: account not found"));
    return Promise.resolve({ bankCode, accountNumber, accountName: "ADA OKAFOR" });
  }
  sendTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("the API never sends transfers"));
  }
  getTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("the API never reads transfers"));
  }
}

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
export const url = process.env["TEST_DATABASE_URL"];

/**
 * Receipts "on-chain" for tests: set one per payout id, or make the RPC fail.
 * Payroll receipts are whatever the fake registry wrote when a run landed,
 * unless a test overrides one in `payroll` (key "run:payee").
 */
export class FakeReceipts implements ReceiptReader {
  readonly receipts = new Map<bigint, ChainReceipt>();
  readonly payroll = new Map<string, ChainReceipt>();
  registry: FakeRegistry | undefined;
  reads = 0;
  failing = false;
  payoutReceipt(payoutId: bigint): Promise<ChainReceipt | null> {
    this.reads += 1;
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.receipts.get(payoutId) ?? null);
  }
  payrollReceipt(runId: bigint, payeeId: number): Promise<ChainReceipt | null> {
    this.reads += 1;
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    const key = `${runId}:${payeeId}`;
    const set = this.payroll.get(key);
    if (set) return Promise.resolve(set);
    const r = this.registry?.receipts.get(key);
    if (!r) return Promise.resolve(null);
    return Promise.resolve({
      grossUsdc: r.nairaLeg + r.usdcLeg,
      usdcLeg: r.usdcLeg,
      nairaLegUsdc: r.nairaLeg,
      ngnOut: r.ngnOut,
      executedRate: r.executedRate,
      referenceRate: r.referenceRate,
      referenceDate: r.referenceDate,
      gapBps: r.gapBps,
      oracleRate: null,
      feeUsdc: r.feeUsdc,
      quoteId: r.quoteId,
      bankRef: null,
      status: r.status === "Paid" ? "paid" : "settled",
      bankReference: null,
      refundTx: null,
      ledger: r.ledger,
    });
  }
}

export const BASE = "http://api.test";
export const PRIVY_APP = "clpaylinetestapp0001";
export const DASHBOARD = "https://app.payline.test";
/** Shared contracts from deploy:treasury-kit, as the API's config names them. */
export const PASSKEY_KIT = {
  webauthnVerifier: "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
  thresholdPolicy: "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ",
  spendingPolicy: "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3",
} as const;

/** Accounts in these tests do not exist on-chain, so SEP-10 checks the master key. */
const horizon = { loadAccount: () => Promise.reject(new NotFoundError("not found", {})) } as unknown as Horizon.Server;

export interface Harness {
  readonly db: Db;
  readonly app: FastifyInstance;
  readonly anchor: FakeAnchor;
  readonly rail: FixedRail;
  readonly payouts: PayoutService;
  readonly facilitator: FakeFacilitator;
  readonly webhooks: WebhookService;
  readonly receipts: FakeReceipts;
  readonly registry: FakeRegistry;
  readonly payroll: PayrollService;
  readonly passkeyWallets: PasskeyWalletService;
  readonly funding: FundingService;
  readonly attestations: FakeAttestations;
  readonly receiver: FakeReceiver;
  /** Moves the payroll service's and the fake chain's clock forward. */
  readonly clock: { offsetMs: number };
  /** Mints a Privy-style access token signed by the test key. */
  privyToken(user: string, overrides?: { audience?: string; issuer?: string; expiresIn?: string; key?: CryptoKey; sid?: string; issuedAt?: number; claims?: Record<string, unknown> }): Promise<string>;
  stellarToken(who: Keypair): Promise<string>;
  close(): Promise<void>;
}

export async function harness(
  options: {
    privy?: boolean;
    passkey?: boolean;
    limits?: Partial<Record<LimitGroup, number>>;
    trustProxy?: number | readonly string[];
    privateProofs?: Omit<PrivateProofOptions, "contractId">;
    /** The passkey relayer's limits; generous unless a test sets its own. */
    relayer?: Partial<RelayerLimits>;
    /** Turns on POST /v1/demo/payroll, signed by the fake registry's treasury. */
    demoPayroll?: Partial<Pick<DemoPayrollOptions, "grossUsdc" | "maxPayees" | "minIntervalMs" | "maxRunsPerDay">>;
    /** Turns on the test USDC faucet, with a fake transfer unless a test gives its own. */
    faucet?: Partial<Pick<FaucetOptions, "limits" | "send" | "balance" | "now">>;
  } = {},
): Promise<Harness> {
  const db = createDb(url ?? "");
  await db.query(`drop schema if exists ${SCHEMA} cascade`);
  await migrate(db);

  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "ES256" };
  const signingKey = Keypair.random();
  const sep10 = new Sep10({
    claim: claimChallenge(db),
    horizon,
    signingKey,
    jwtSecret: "s".repeat(32),
    homeDomain: "api.test",
    webAuthDomain: "api.test",
    issuer: `${BASE}/v1/auth/stellar`,
    networkPassphrase: Networks.TESTNET,
  });
  const privy = options.privy === false ? undefined : new PrivyVerifier({ appId: PRIVY_APP, keys: createLocalJWKSet({ keys: [jwk] }) });
  const auth = new Authenticator(privy ? { db, sep10, privy } : { db, sep10 });
  const anchor = new FakeAnchor();
  const rail = new FixedRail();
  const client = new AnchorClient({
    baseUrl: ANCHOR_URL,
    key: Keypair.random(),
    networkPassphrase: Networks.TESTNET,
    anchorSigningKey: anchor.signingKey.publicKey(),
    homeDomain: ANCHOR_HOME,
    usdcAsset: USDC_ASSET,
    fetch: anchor.fetch,
  });
  const payouts = new PayoutService({ db, anchor: client, contractId: CONTRACT_ID });
  const facilitator = new FakeFacilitator();
  const resourceServer = new x402ResourceServer(facilitator).register("stellar:testnet", new ExactStellarScheme());
  await resourceServer.initialize();
  const x402 = new X402Service({
    db,
    payouts,
    server: resourceServer,
    usdcContract: USDC_SAC,
    limits: { perPaymentKobo: 5_000_000n, perDayKobo: 10_000_000n },
    accountRefSecret: "r".repeat(32),
    resourceUrl: `${BASE}/v1/x402/payouts`,
    log: () => undefined,
  });
  // Test receivers listen on 127.0.0.1, so private addresses are allowed here (and refused in their own test).
  const webhooks = new WebhookService({ db, secretKey: "w".repeat(32), allowPrivate: true, timeoutMs: 2_000 });
  const receipts = new FakeReceipts();
  const clock = { offsetMs: 0 };
  const now = () => new Date(Date.now() + clock.offsetMs);
  const registry = new FakeRegistry();
  registry.now = now;
  receipts.registry = registry;
  const relayerBudget = new RelayerBudget({
    db,
    limits: { perUserDailyStroops: 1_000_000_000_000n, totalDailyStroops: 10_000_000_000_000n, walletsPerIpDaily: 1000, ...options.relayer },
    now,
  });
  const payroll = new PayrollService({
    db,
    registry,
    receipts,
    anchor: client,
    referenceRate: () => Promise.resolve({ rate: 13_970_317_000n, rateDate: "2026-12-14" }),
    relayerBudget,
    now,
  });
  const passkeyWallets = new PasskeyWalletService({
    db,
    chain: registry,
    budget: relayerBudget,
    config: {
      dailyFeeStroopsPerUser: 100_000_000n,
      maxFeeStroopsPerCall: 20_000_000n,
      totalDailyFeeStroops: 10_000_000_000_000n,
      walletDeployMaxFeeStroops: 1_500_000_000n,
      walletsPerIpDaily: 1000,
      relayer: registry.relayer,
      webauthnVerifier: PASSKEY_KIT.webauthnVerifier,
      thresholdPolicy: PASSKEY_KIT.thresholdPolicy,
      spendingPolicy: PASSKEY_KIT.spendingPolicy,
      accountWasmHash: "ab".repeat(32),
    },
    registryContractId: CONTRACT_ID,
    usdcIssuer: USDC_ISSUER,
    allowedOrigin: (origin) => origin === DASHBOARD,
    now,
  });
  const attestations = new FakeAttestations();
  const receiver = new FakeReceiver();
  receiver.now = now;
  const funding = new FundingService({
    db,
    treasuryFor: fundingDestination({
      employerTreasury: (session) => payroll.payrollAccount(session),
      ...(passkeyWallets ? { passkeyWallet: async (session) => (await passkeyWallets.get(session))?.contractId ?? null } : {}),
    }),
    attestations,
    receiver,
    canHoldUsdc: async (account) => !registry.noTrustline.has(account),
    maxFeeUnits: 500n,
    now,
  });
  const app = buildServer({
    db,
    auth,
    sep10,
    signingKey: signingKey.publicKey(),
    networkPassphrase: Networks.TESTNET,
    baseUrl: BASE,
    corsOrigins: [DASHBOARD],
    payouts: { banks: new Banks(rail), payouts, contractId: CONTRACT_ID, receipts, ...(options.privateProofs ? { privateProofs: options.privateProofs } : {}) },
    x402,
    webhooks,
    payroll,
    funding,
    reserves: {
      contractId: CONTRACT_ID,
      reader: {
        reserves: () => Promise.resolve({ anchor: Keypair.random().publicKey(), heldUsdc: 0n, owedUsdc: 0n, owedKobo: 0n, openReceipts: 0, covered: true }),
        oracleRate: () => Promise.resolve({ ok: false, reason: "unavailable" }),
      },
    },
    ...(options.passkey === false ? {} : { passkeyWallets }),
    ...(options.faucet
      ? {
          faucet: new FaucetService({
            db,
            signer: Keypair.random(),
            usdc: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP",
            limits: { perClaim: 250_000_000n, perDay: 5_000_000_000n },
            send: () => Promise.resolve(randomBytes(32).toString("hex")),
            balance: () => Promise.resolve(100_000_000_000n),
            ...options.faucet,
          }),
        }
      : {}),
    ...(options.demoPayroll
      ? {
          demoPayroll: new DemoPayrollService({
            db,
            payroll,
            treasury: registry.treasury,
            contractId: CONTRACT_ID,
            networkPassphrase: Networks.TESTNET,
            grossUsdc: 10_000_000n,
            maxPayees: 3,
            minIntervalMs: 300_000,
            maxRunsPerDay: 24,
            ...options.demoPayroll,
          }),
        }
      : {}),
    // Tests share one app and one caller IP, so keyless limits are generous unless a test sets its own.
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    limiter: new RateLimiter({ limits: { ...GENEROUS, ...options.limits } }),
  });

  return {
    db,
    app,
    anchor,
    rail,
    payouts,
    facilitator,
    webhooks,
    receipts,
    registry,
    payroll,
    passkeyWallets,
    funding,
    attestations,
    receiver,
    clock,
    privyToken: (user, o = {}) =>
      new SignJWT({ sid: o.sid ?? "session-1", ...o.claims })
        .setProtectedHeader({ alg: "ES256", kid: "test", typ: "JWT" })
        .setIssuer(o.issuer ?? "privy.io")
        .setAudience(o.audience ?? PRIVY_APP)
        .setSubject(user)
        .setIssuedAt(o.issuedAt)
        .setExpirationTime(o.expiresIn ?? "1h")
        .sign(o.key ?? privateKey),
    async stellarToken(who) {
      const challenge = await app.inject({ method: "GET", url: `/v1/auth/stellar?account=${who.publicKey()}` });
      expect(challenge.statusCode).toBe(200);
      const tx = TransactionBuilder.fromXDR(challenge.json<{ transaction: string }>().transaction, Networks.TESTNET);
      tx.sign(who);
      const res = await app.inject({ method: "POST", url: "/v1/auth/stellar", payload: { transaction: tx.toXDR() } });
      expect(res.statusCode).toBe(200);
      return res.json<{ token: string }>().token;
    },
    async close() {
      await app.close();
      await anchor.app.close();
      await db.end();
    },
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export async function truncate(db: Db): Promise<void> {
  await db.query("truncate idempotency_keys, relayer_fees, rate_limits, passkey_challenges, passkey_wallets, funding_intents, prepared_txs, payroll_legs, payroll_runs, bank_accounts, webhook_deliveries, webhook_endpoints, events, payouts, quotes, agents, api_keys, identities, memberships, organizations, users, sep10_challenges cascade");
}
