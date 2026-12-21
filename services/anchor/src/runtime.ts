import { Asset, Horizon, Networks, rpc, scValToNative } from "@stellar/stellar-sdk";
import { NombaRail, type BankRail } from "@payline/bank-rail";
import { fetchCbnUsdRate, type ReferenceRate } from "@payline/shared";
import { HORIZON_URL, RPC_URL } from "@payline/stellar";
import { Chain } from "./chain.js";
import type { AnchorConfig } from "./config.js";
import { createDb, type Db } from "./db/index.js";
import { QuoteService } from "./quotes.js";
import { Settler } from "./settler.js";
import { PayrollSettler } from "./payroll.js";
import { buildServer } from "./http/server.js";
import { Sep10 } from "@payline/stellar";
import { claimChallenge } from "./http/challenges.js";
import { CustomerService } from "./sep/customers.js";
import { SepTransactions } from "./sep/transactions.js";
import type { FastifyInstance } from "fastify";
import { OracleCheck } from "./oracle-check.js";
import { RatePublisher } from "./rate-publisher.js";

export interface Runtime {
  readonly db: Db;
  readonly horizon: Horizon.Server;
  readonly chain: Chain;
  readonly rail: BankRail;
  readonly usdc: Asset;
  readonly feeBps: number;
  readonly feesAccount: string;
  readonly quotes: QuoteService;
  readonly settler: Settler;
  readonly payroll: PayrollSettler;
  readonly referenceRate: () => Promise<ReferenceRate>;
  /** Publishes the naira's market price to Payline's feed, when RATE_FEED_* are set. */
  readonly ratePublisher: RatePublisher | null;
  /** Builds the HTTP server (SEP-10, SEP-38, payouts). Not listening until the caller says so. */
  readonly http: (logger?: boolean) => FastifyInstance;
}

interface RegistryConfig {
  anchor: string;
  settler: string;
  token: string;
  fee_to: string;
  fee_bps: number;
  rate_guard?: {
    max_reference_drift_bps: number;
    max_executed_gap_bps: number;
    ngn: { contract: string };
    usdc: { contract: string };
  };
}

/**
 * Wires the anchor together and checks it against the deployed contract:
 * our anchor and settler keys, the USDC token and the fee must be exactly
 * what payline_registry was constructed with, or we refuse to start.
 */
export async function createRuntime(config: AnchorConfig, log: (message: string) => void): Promise<Runtime> {
  const db = createDb(config.databaseUrl);
  const server = new rpc.Server(RPC_URL);
  const chain = new Chain({ db, server, networkPassphrase: Networks.TESTNET });
  const usdc = new Asset("USDC", config.usdcIssuer);

  const raw = await chain.read(config.settler.publicKey(), config.contractId, "config", []);
  if (!raw) throw new Error("payline_registry returned no config");
  const registry = scValToNative(raw) as RegistryConfig;
  const mismatch: string[] = [];
  if (registry.anchor !== config.anchor.publicKey()) mismatch.push("ANCHOR_SECRET is not the contract's anchor");
  if (registry.settler !== config.settler.publicKey()) mismatch.push("SETTLER_SECRET is not the contract's settler");
  if (registry.token !== usdc.contractId(Networks.TESTNET)) mismatch.push("USDC_ISSUER does not match the contract's token");
  const guard = registry.rate_guard;
  if (!guard) mismatch.push("the contract has no rate guard: deploy the current payline_registry (pnpm deploy:registry)");
  if (guard && config.rateFeed && config.rateFeed.contractId !== guard.ngn.contract) {
    mismatch.push("RATE_FEED_CONTRACT_ID is not the naira feed the contract reads");
  }
  if (mismatch.length || !guard) throw new Error(`refusing to start: ${mismatch.join("; ")}`);

  const rail = new NombaRail(config.nomba ? { credentials: config.nomba } : {});
  // Sandbox only: applies only while the rail cannot check status (no Nomba account). See sandbox.ts.
  const assumeMs = config.sandboxAssumePaidAfterSeconds * 1000;
  const sandboxAssume = assumeMs > 0 && !rail.canQueryStatus ? { sandboxAssumePaidAfterMs: assumeMs } : {};
  if (assumeMs > 0) {
    log(
      rail.canQueryStatus
        ? "SANDBOX_ASSUME_PAID_AFTER_SECONDS is ignored: the bank rail reports real transfer status"
        : `SANDBOX ONLY: transfers the bank accepted are treated as paid after ${config.sandboxAssumePaidAfterSeconds}s (bank reference sandbox-assumed-...)`,
    );
  }
  const rates = cachedRate(() => fetchCbnUsdRate(), 10 * 60_000);
  // The contract checks every naira rate against the oracles; the anchor checks first so nobody pays into a refused quote.
  const oracle = new OracleCheck({
    bands: { maxReferenceDriftBps: guard.max_reference_drift_bps, maxExecutedGapBps: guard.max_executed_gap_bps },
    read: async () => {
      const value = await chain.read(config.settler.publicKey(), config.contractId, "oracle_rate", []);
      if (!value) throw new Error("oracle_rate returned nothing");
      return scValToNative(value) as { rate: bigint };
    },
  });
  const quotes = new QuoteService({
    rateCheck: (reference, executed) => oracle.check(reference, executed),
    db,
    rail,
    referenceRate: rates,
    bankRefSecret: config.bankRefSecret,
    anchorAccount: config.anchor.publicKey(),
    spreadBps: config.spreadBps,
    feeBps: registry.fee_bps,
    quoteTtlSeconds: config.quoteTtlSeconds,
  });
  const settler = new Settler({
    db,
    chain,
    rail,
    contractId: config.contractId,
    settler: config.settler,
    anchor: config.anchor,
    feesAccount: registry.fee_to,
    usdc,
    senderName: "Payline",
    log,
    ...sandboxAssume,
    ...(config.proofSecret ? { proofSecret: config.proofSecret } : {}),
  });
  const payroll = new PayrollSettler({
    db,
    chain,
    rail,
    contractId: config.contractId,
    settler: config.settler,
    anchor: config.anchor,
    usdc,
    senderName: "Payline",
    log,
    ...sandboxAssume,
  });
  const horizon = new Horizon.Server(HORIZON_URL);
  const sep10 = new Sep10({
    claim: claimChallenge(db),
    horizon,
    signingKey: config.sep10SigningKey,
    jwtSecret: config.sep10JwtSecret,
    homeDomain: config.homeDomain,
    webAuthDomain: config.homeDomain,
    issuer: `${config.baseUrl}/auth`,
    networkPassphrase: Networks.TESTNET,
  });
  const customers = new CustomerService({ db, rail, bankName: async (code) => (await quotes.bank(code)).name });
  const sepTransactions = new SepTransactions({ db, quotes, customers });
  const http = (logger = false) =>
    buildServer({
      db,
      quotes,
      sep10,
      referenceRate: rates,
      usdcIssuer: config.usdcIssuer,
      signingKey: config.sep10SigningKey.publicKey(),
      anchorAccount: config.anchor.publicKey(),
      networkPassphrase: Networks.TESTNET,
      baseUrl: config.baseUrl,
      spreadBps: config.spreadBps,
      feeBps: registry.fee_bps,
      logger,
      sep: { customers, transactions: sepTransactions },
    });
  return {
    db,
    horizon,
    chain,
    rail,
    usdc,
    feeBps: registry.fee_bps,
    feesAccount: registry.fee_to,
    quotes,
    settler,
    payroll,
    referenceRate: rates,
    ratePublisher: config.rateFeed ? new RatePublisher({ ...config.rateFeed, log }) : null,
    http,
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
