import { Asset, Horizon, Networks, rpc, scValToNative } from "@stellar/stellar-sdk";
import { NOMBA_TRANSFER_ENDPOINT, NombaRail, ProvingRail, type BankRail } from "@payline/bank-rail";
import { fetchCbnUsdRate, type ReferenceRate } from "@payline/shared";
import { HORIZON_URL, RPC_URL } from "@payline/stellar";
import { Chain, horizonHistory } from "./chain.js";
import type { AnchorConfig } from "./config.js";
import { createDb, type Db } from "./db/index.js";
import { QuoteService } from "./quotes.js";
import { Settler } from "./settler.js";
import { PayrollSettler } from "./payroll.js";
import { buildServer, type ServerOptions } from "./http/server.js";
import { Sep10 } from "@payline/stellar";
import { claimChallenge } from "./http/challenges.js";
import { CustomerService } from "./sep/customers.js";
import { SepTransactions } from "./sep/transactions.js";
import type { FastifyInstance } from "fastify";
import { OracleCheck } from "./oracle-check.js";
import { RatePublisher } from "./rate-publisher.js";
import { BankProofSubmitter } from "./bank-proofs.js";
import { reclaimProver } from "./reclaim-prover.js";
import { requireCurrentRegistry } from "./registry-check.js";
import { RateLimiter } from "./http/limits.js";

const NETWORK_TIMEOUT_MS = 30_000;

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
  /** SEP-6/24/31 transactions; quotes payments for SEP-6 withdrawals opened without an amount. */
  readonly sepTransactions: SepTransactions;
  readonly referenceRate: () => Promise<ReferenceRate>;
  /** Publishes the naira's market price to Payline's feed, when RATE_FEED_* are set. */
  readonly ratePublisher: RatePublisher | null;
  /** Puts zkTLS bank proofs on chain, when RECLAIM_ORG_SECRET and BANK_PROOF_CONTRACT_ID are set. */
  readonly bankProofs: BankProofSubmitter | null;
  /** Builds the HTTP server (SEP-10, SEP-38, payouts). Not listening until the caller says so. */
  readonly http: (logger?: boolean, health?: ServerOptions["health"]) => FastifyInstance;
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
  // No outside call may hang a worker stage: RPC and Horizon requests give up after 30 s (transient, retried).
  const server = new rpc.Server(RPC_URL, { timeout: NETWORK_TIMEOUT_MS });
  const horizon = new Horizon.Server(HORIZON_URL);
  horizon.httpClient.defaults.timeout = NETWORK_TIMEOUT_MS;
  // Horizon's full history proves a transaction RPC forgot never landed, before a replacement is built.
  const chain = new Chain({ db, server, networkPassphrase: Networks.TESTNET, history: horizonHistory(horizon, HORIZON_URL) });
  const usdc = new Asset("USDC", config.usdcIssuer);

  await requireCurrentRegistry((method) => chain.read(config.settler.publicKey(), config.contractId, method, []));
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

  const nomba = new NombaRail(config.nomba ? { credentials: config.nomba } : {});
  // With a Reclaim org token, transfers go through the zkTLS attestor and come back with a signed proof.
  const rail: BankRail = config.bankProof ? new ProvingRail(nomba, reclaimProver({ orgToken: config.bankProof.reclaimOrgToken }), log) : nomba;
  if (config.bankProof) await checkBankProofContract(chain, config, log);
  // Sandbox only: config refuses it with a Nomba account, whose rail reports real status. See sandbox.ts.
  const assumeMs = config.sandboxAssumePaidAfterSeconds * 1000;
  const sandboxAssume = assumeMs > 0 && !rail.canQueryStatus ? { sandboxAssumePaidAfterMs: assumeMs } : {};
  if (assumeMs > 0) {
    log(`SANDBOX ONLY: transfers the bank accepted are treated as paid after ${config.sandboxAssumePaidAfterSeconds}s (bank reference sandbox-assumed-...)`);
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
  const sepTransactions = new SepTransactions({ db, quotes, customers, log });
  const http = (logger = false, health?: ServerOptions["health"]) =>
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
      apiClients: config.apiClients,
      limiter: new RateLimiter({ limits: { bank_api_client: config.apiClientPerMinute } }),
      trustProxy: config.trustProxy,
      sep: { customers, transactions: sepTransactions },
      ...(health === undefined ? {} : { health }),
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
    sepTransactions,
    referenceRate: rates,
    ratePublisher: config.rateFeed ? new RatePublisher({ ...config.rateFeed, log }) : null,
    bankProofs: config.bankProof
      ? new BankProofSubmitter({ db, chain, contractId: config.bankProof.contractId, submitter: config.settler, log })
      : null,
    http,
  };
}

/** The proof contract must check receipts in the same registry the anchor writes them to. */
async function checkBankProofContract(chain: Chain, config: AnchorConfig, log: (message: string) => void): Promise<void> {
  if (!config.bankProof) return;
  const raw = await chain.read(config.settler.publicKey(), config.bankProof.contractId, "config", []);
  if (!raw) throw new Error("payline_bank_proof returned no config");
  const proof = scValToNative(raw) as { registry: string; endpoint: string };
  if (proof.registry !== config.contractId) throw new Error("refusing to start: BANK_PROOF_CONTRACT_ID reads receipts from another registry");
  if (proof.endpoint !== NOMBA_TRANSFER_ENDPOINT) throw new Error(`refusing to start: BANK_PROOF_CONTRACT_ID proves ${proof.endpoint}, not ${NOMBA_TRANSFER_ENDPOINT}`);
  log(`bank transfers are proved with zkTLS (payline_bank_proof ${config.bankProof.contractId})`);
}

/**
 * Caches the CBN rate. Concurrent callers share one fetch, and a failed fetch
 * is not cached. Once the rate is older than `ttlMs` it is refreshed in the
 * background while callers keep the last good one, for up to `staleMs`: a slow
 * or down CBN feed (it publishes once a day) does not hold up every quote.
 * Past that, callers wait for a fresh rate, or get the fetch's error.
 */
export function cachedRate(
  fetchRate: () => Promise<ReferenceRate>,
  ttlMs: number,
  staleMs = 6 * 60 * 60_000,
  now: () => number = Date.now,
): () => Promise<ReferenceRate> {
  let good: { at: number; value: ReferenceRate } | undefined;
  let inflight: Promise<ReferenceRate> | undefined;
  return () => {
    const t = now();
    if (good && t - good.at <= ttlMs) return Promise.resolve(good.value);
    if (!inflight) {
      const started = fetchRate().then((value) => {
        good = { at: now(), value };
        return value;
      });
      inflight = started;
      started.then(
        () => (inflight = inflight === started ? undefined : inflight),
        () => (inflight = inflight === started ? undefined : inflight),
      );
    }
    if (good && t - good.at <= staleMs) return Promise.resolve(good.value);
    return inflight;
  };
}
