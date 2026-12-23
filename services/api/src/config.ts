import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { PUBLIC_LIMITS } from "./rate-limit.js";

export interface ApiConfig {
  readonly databaseUrl: string;
  /** Postgres: how long to wait for a connection, and the longest one statement may run. */
  readonly dbConnectTimeoutMs: number;
  readonly dbStatementTimeoutMs: number;
  readonly port: number;
  /** Public base URL; its host is the SEP-10 home domain. */
  readonly baseUrl: string;
  readonly homeDomain: string;
  /** Signs SEP-10 challenges for Stellar sign-in. Holds no money. */
  readonly sep10SigningKey: Keypair;
  /** HS256 key for Stellar sign-in tokens. */
  readonly sessionSecret: string;
  /** Payline's own Privy app id; email and Google sign-in are off without it. */
  readonly privyAppId?: string;
  readonly corsOrigins: readonly string[];
  /**
   * Whose X-Forwarded-For to believe for the caller's IP (rate limits): a hop
   * count (1 behind a platform proxy such as Railway's), the addresses of the
   * MCP server and other proxies in front, or `true` for a proxy that overwrites
   * the header. Never anything but `false` when the API is reachable directly.
   */
  readonly trustProxy: boolean | number | readonly string[];
  /** The anchor that quotes and pays naira (ours on testnet), and the API's key for signing in to it. */
  readonly anchorUrl: string;
  readonly anchorClientKey: Keypair;
  readonly contractId: string;
  readonly usdcIssuer: string;
  readonly syncIntervalMs: number;
  /** The worker exits (for the host to restart it) when one of its loops is stuck in a pass this long (API_WORKER_STALE_SECONDS). */
  readonly workerStaleMs: number;
  /**
   * Unpaid x402 payout requests (each a firm quote at the anchor) per minute,
   * across every caller (API_KEYLESS_QUOTES_PER_MINUTE). Kept below the
   * anchor's per-API-client limit, so keyless traffic cannot use it all up.
   */
  readonly keylessQuotesPerMinute: number;
  /** x402: the facilitator that verifies and settles agents' payments. */
  readonly facilitatorUrl: string;
  /** Soroban RPC, for reading receipts from the contract. */
  readonly rpcUrl: string;
  /** Agent limits, in kobo, enforced in code. */
  readonly agentCapPerPaymentKobo: bigint;
  readonly agentCapPerDayKobo: bigint;
  /** Key for the bank-account hash behind the per-account agent limit. */
  readonly accountRefSecret: string;
  /** Master key webhook endpoint secrets are derived from. */
  readonly webhookSecret: string;
  /** Local development only: webhooks may go to http:// and private addresses. */
  readonly webhookAllowPrivate: boolean;
  /** Treasury funding over Circle CCTP; off (no /v1/funding routes) until CCTP_RELAYER_SECRET is set. */
  readonly cctp?: CctpConfig;
  /**
   * Private receipts: the same PROOF_SECRET as the anchor, which derives each
   * payout's proof secret. Off (GET /v1/receipts/{id}/private-proof answers 503) when unset.
   */
  readonly proofSecret?: string;
  /**
   * Passkey wallets for people who sign in with email or Google; off (no
   * /v1/passkey-wallet routes) until PASSKEY_RELAYER_SECRET is set.
   */
  readonly passkey?: PasskeyConfig;
  /**
   * The hosted demo payroll (POST /v1/demo/payroll): the demo business's
   * account, which must not be the registry's admin. Off (no /v1/demo routes) until
   * API_DEMO_PAYROLL_SECRET is set.
   */
  readonly demoPayroll?: DemoPayrollConfig;
  /** Set: x402 payments are verified and settled here, by PayLine's own facilitator, not at facilitatorUrl. */
  readonly localFacilitator?: LocalFacilitatorConfig;
  /** The in-app test USDC faucet for passkey wallets, when FAUCET_SECRET is set (faucet.ts). */
  readonly faucet?: FaucetConfig;
}

export interface FaucetConfig {
  /** A testnet account holding test USDC and XLM only, used for nothing else. */
  readonly signer: Keypair;
  /** USDC per claim, 7 decimals. */
  readonly perClaim: bigint;
  /** USDC for everyone per rolling 24 hours, 7 decimals. */
  readonly perDay: bigint;
}

export interface DemoPayrollConfig {
  readonly treasury: Keypair;
  /** Gross pay per payee, in USDC stroops. */
  readonly grossUsdc: bigint;
  readonly maxPayees: number;
  readonly minIntervalMs: number;
  readonly maxRunsPerDay: number;
}

export interface PasskeyConfig {
  /** Most XLM fees the relayer pays for one person's calls per rolling 24 hours, in stroops. */
  readonly dailyFeeStroopsPerUser: bigint;
  /** Most XLM fees the relayer pays for any one call, in stroops. */
  readonly maxFeeStroopsPerCall: bigint;
  /** Most XLM fees the relayer pays in total, for everyone, per rolling 24 hours, in stroops. */
  readonly totalDailyFeeStroops: bigint;
  /** Most XLM the relayer pays to deploy one passkey wallet, in stroops. */
  readonly walletDeployMaxFeeStroops: bigint;
  /** New passkey wallets per IP address per rolling 24 hours. */
  readonly walletsPerIpDaily: number;
  /**
   * Deploys passkey wallets and pays the network fee for calls they sign. Holds
   * XLM only: it is no signer on any wallet and cannot approve anything.
   */
  readonly relayer: Keypair;
  /** Shared contracts from `pnpm deploy:treasury-kit`. */
  readonly webauthnVerifier: string;
  readonly thresholdPolicy: string;
  readonly spendingPolicy: string;
  /** The uploaded treasury account code, 64 hex characters. */
  readonly accountWasmHash: string;
}

export interface CctpConfig {
  /** Pays the network fee for Circle's mint_and_forward on Stellar. Holds XLM only, never USDC. */
  readonly relayer: Keypair;
  /** Circle's attestation API (Iris); the sandbox host serves testnets. */
  readonly irisUrl: string;
  /** Highest fee Circle may take from a burn, in 6-decimal units. */
  readonly maxFeeUnits: bigint;
  /** 2000 (Standard, finalized) or 1000 (Fast, confirmed). */
  readonly minFinality: number;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** Loads the repository's .env (if present) without overriding variables already set. */
export function loadEnvFile(root: string): void {
  // PAYLINE_ENV=hosted reads .env.hosted: the hosted demo's own keys and contracts, kept apart from development's.
  const name = process.env["PAYLINE_ENV"]?.trim();
  if (name && !/^[a-z][a-z0-9-]{0,30}$/.test(name)) throw new Error("PAYLINE_ENV must be a short lowercase name such as hosted");
  const file = resolve(root, name ? `.env.${name}` : ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`${name} is not set`);
  return value;
}

function url(name: string, value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
}

/**
 * API_TRUST_PROXY: false; a number of proxy hops (1 behind one platform proxy such
 * as Railway's, so the caller is the address that proxy saw and a forged
 * X-Forwarded-For changes nothing); a list of proxy addresses or CIDR ranges; or
 * true, which believes the leftmost forwarded address and so only suits a proxy
 * that overwrites the header.
 */
export function parseTrustProxy(raw: string): boolean | number | readonly string[] {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^[0-9]+$/.test(raw)) {
    const hops = Number(raw);
    if (hops < 1 || hops > 10) throw new ConfigError("API_TRUST_PROXY hops must be from 1 to 10 (use false for none)");
    return hops;
  }
  const list = raw.split(",").map((a) => a.trim()).filter(Boolean);
  if (!list.length || !list.every((a) => /^[0-9a-fA-F:.]+(\/[0-9]{1,3})?$/.test(a))) {
    throw new ConfigError("API_TRUST_PROXY must be false, a number of proxy hops, a comma-separated list of IP addresses or CIDR ranges, or true");
  }
  return list;
}

/** A hosted deployment: NODE_ENV=production, or running on Railway. Local defaults such as localhost URLs are refused there. */
export function isHosted(env: NodeJS.ProcessEnv): boolean {
  return env["NODE_ENV"]?.trim() === "production" || Boolean(env["RAILWAY_ENVIRONMENT"]?.trim());
}

function millis(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim() || String(fallback);
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || value < min || value > max) throw new ConfigError(`${name} must be ${min} to ${max} milliseconds`);
  return value;
}

function wholeNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim() || String(fallback);
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || value < min || value > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  if ((env["STELLAR_NETWORK"] ?? "testnet") !== "testnet") throw new ConfigError("Payline runs on Stellar testnet only");
  const hosted = isHosted(env);

  const signing = required(env, "API_SEP10_SIGNING_SECRET");
  if (!StrKey.isValidEd25519SecretSeed(signing)) throw new ConfigError("API_SEP10_SIGNING_SECRET is not a Stellar secret key");
  const sessionSecret = required(env, "API_SESSION_SECRET");
  if (Buffer.byteLength(sessionSecret) < 32) throw new ConfigError("API_SESSION_SECRET must be at least 32 bytes");

  // PORT is what hosting platforms such as Railway set; API_PORT wins when both are set.
  const portRaw = env["API_PORT"]?.trim() || env["PORT"]?.trim() || "8788";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError("API_PORT must be a port number");

  // On a host, a localhost default would put the wrong home domain in every sign-in token and webhook link.
  if (hosted && !env["API_BASE_URL"]?.trim()) throw new ConfigError("API_BASE_URL is not set (required when NODE_ENV=production or on Railway)");
  const baseUrl = (env["API_BASE_URL"]?.trim() || `http://localhost:${port}`).replace(/\/+$/, "");
  const homeDomain = url("API_BASE_URL", baseUrl).host;

  const corsOrigins = (env["API_CORS_ORIGINS"] ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => {
      const parsed = url("API_CORS_ORIGINS", o);
      if (parsed.origin !== o) throw new ConfigError(`API_CORS_ORIGINS entries must be bare origins like https://app.example.com, got ${o}`);
      return o;
    });

  const anchorClient = required(env, "API_ANCHOR_CLIENT_SECRET");
  if (!StrKey.isValidEd25519SecretSeed(anchorClient)) throw new ConfigError("API_ANCHOR_CLIENT_SECRET is not a Stellar secret key");
  if (hosted && !env["ANCHOR_URL"]?.trim()) throw new ConfigError("ANCHOR_URL is not set (required when NODE_ENV=production or on Railway)");
  const anchorUrl = (env["ANCHOR_URL"]?.trim() || "http://localhost:8787").replace(/\/+$/, "");
  url("ANCHOR_URL", anchorUrl);
  const contractId = required(env, "PAYLINE_CONTRACT_ID");
  if (!StrKey.isValidContract(contractId)) throw new ConfigError("PAYLINE_CONTRACT_ID is not a contract address");
  const usdcIssuer = required(env, "USDC_ISSUER");
  if (!StrKey.isValidEd25519PublicKey(usdcIssuer)) throw new ConfigError("USDC_ISSUER is not a G... address");
  const syncRaw = env["API_SYNC_MS"]?.trim() || "3000";
  const syncIntervalMs = Number(syncRaw);
  if (!Number.isInteger(syncIntervalMs) || syncIntervalMs < 500 || syncIntervalMs > 60_000) throw new ConfigError("API_SYNC_MS must be 500 to 60000");

  const staleRaw = env["API_WORKER_STALE_SECONDS"]?.trim() || "600";
  const workerStaleSeconds = Number(staleRaw);
  if (!/^[0-9]+$/.test(staleRaw) || workerStaleSeconds < 60 || workerStaleSeconds > 86_400) throw new ConfigError("API_WORKER_STALE_SECONDS must be 60 to 86400");

  const keylessRaw = env["API_KEYLESS_QUOTES_PER_MINUTE"]?.trim() || String(PUBLIC_LIMITS.x402_all);
  const keylessQuotesPerMinute = Number(keylessRaw);
  if (!/^[0-9]+$/.test(keylessRaw) || keylessQuotesPerMinute < 1 || keylessQuotesPerMinute > 100_000) {
    throw new ConfigError("API_KEYLESS_QUOTES_PER_MINUTE must be a whole number from 1 to 100000");
  }

  const facilitatorUrl = (env["FACILITATOR_URL"]?.trim() || "https://x402.org/facilitator").replace(/\/+$/, "");
  url("FACILITATOR_URL", facilitatorUrl);
  const rpcUrl = (env["STELLAR_RPC_URL"]?.trim() || "https://soroban-testnet.stellar.org").replace(/\/+$/, "");
  url("STELLAR_RPC_URL", rpcUrl);
  const naira = (name: string, fallback: number): bigint => {
    const raw = env[name]?.trim() || String(fallback);
    if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < 100) throw new ConfigError(`${name} must be a whole naira amount of at least 100`);
    return BigInt(raw) * 100n;
  };
  const agentCapPerPaymentKobo = naira("AGENT_CAP_PER_PAYMENT_NGN", 50_000);
  const agentCapPerDayKobo = naira("AGENT_CAP_PER_DAY_NGN", 100_000);
  if (agentCapPerDayKobo < agentCapPerPaymentKobo) throw new ConfigError("AGENT_CAP_PER_DAY_NGN must be at least AGENT_CAP_PER_PAYMENT_NGN");
  const accountRefSecret = required(env, "API_ACCOUNT_REF_SECRET");
  if (Buffer.byteLength(accountRefSecret) < 32) throw new ConfigError("API_ACCOUNT_REF_SECRET must be at least 32 bytes");

  const webhookSecret = required(env, "API_WEBHOOK_SECRET");
  if (Buffer.byteLength(webhookSecret) < 32) throw new ConfigError("API_WEBHOOK_SECRET must be at least 32 bytes");
  const allowPrivate = env["API_WEBHOOK_ALLOW_PRIVATE"]?.trim() || "false";
  if (allowPrivate !== "true" && allowPrivate !== "false") throw new ConfigError("API_WEBHOOK_ALLOW_PRIVATE must be true or false");

  const trustRaw = env["API_TRUST_PROXY"]?.trim() || "false";
  const trustProxy = parseTrustProxy(trustRaw);

  const privyAppId = env["PRIVY_APP_ID"]?.trim();
  const cctp = readCctpConfig(env);
  const passkey = readPasskeyConfig(env);
  const demoPayroll = readDemoPayrollConfig(env);
  const localFacilitator = readLocalFacilitatorConfig(env);
  if (localFacilitator) {
    // Its own account only: two services sending from one account would collide on sequence numbers.
    const others = [signing, anchorClient, cctp?.relayer.secret(), passkey?.relayer.secret(), demoPayroll?.treasury.secret()];
    if (others.includes(localFacilitator.signer.secret())) throw new ConfigError("X402_FACILITATOR_SECRET must be a key used for nothing else");
  }
  const faucet = readFaucetConfig(env);
  if (faucet) {
    if (!passkey) throw new ConfigError("FAUCET_SECRET needs the passkey wallets on (PASSKEY_RELAYER_SECRET): the faucet pays only passkey wallets");
    const others = [signing, anchorClient, cctp?.relayer.secret(), passkey.relayer.secret(), demoPayroll?.treasury.secret(), localFacilitator?.signer.secret()];
    if (others.includes(faucet.signer.secret())) throw new ConfigError("FAUCET_SECRET must be a key used for nothing else");
  }
  const proofSecret = env["PROOF_SECRET"]?.trim();
  if (proofSecret && Buffer.byteLength(proofSecret) < 32) throw new ConfigError("PROOF_SECRET must be at least 32 bytes");
  const dbConnectTimeoutMs = millis(env, "DATABASE_CONNECT_TIMEOUT_MS", 10_000, 500, 120_000);
  const dbStatementTimeoutMs = millis(env, "DATABASE_STATEMENT_TIMEOUT_MS", 30_000, 1_000, 600_000);
  const config: ApiConfig = {
    databaseUrl: required(env, "DATABASE_URL"),
    dbConnectTimeoutMs,
    dbStatementTimeoutMs,
    port,
    baseUrl,
    homeDomain,
    sep10SigningKey: Keypair.fromSecret(signing),
    sessionSecret,
    corsOrigins,
    trustProxy,
    anchorUrl,
    anchorClientKey: Keypair.fromSecret(anchorClient),
    contractId,
    usdcIssuer,
    syncIntervalMs,
    keylessQuotesPerMinute,
    workerStaleMs: workerStaleSeconds * 1000,
    facilitatorUrl,
    rpcUrl,
    agentCapPerPaymentKobo,
    agentCapPerDayKobo,
    accountRefSecret,
    webhookSecret,
    webhookAllowPrivate: allowPrivate === "true",
  };
  return { ...config, ...(privyAppId ? { privyAppId } : {}), ...(cctp ? { cctp } : {}), ...(proofSecret ? { proofSecret } : {}), ...(passkey ? { passkey } : {}), ...(demoPayroll ? { demoPayroll } : {}), ...(localFacilitator ? { localFacilitator } : {}), ...(faucet ? { faucet } : {}) };
}

/** A whole or decimal USDC amount (7 decimals) in an env var, within bounds. */
function usdcAmount(env: NodeJS.ProcessEnv, name: string, fallback: string, max: number): bigint {
  const raw = env[name]?.trim() || fallback;
  if (!/^[0-9]{1,6}(\.[0-9]{1,7})?$/.test(raw) || Number(raw) <= 0 || Number(raw) > max) {
    throw new ConfigError(`${name} must be a USDC amount above 0 and at most ${max}`);
  }
  const [whole = "0", fraction = ""] = raw.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
}

export function readFaucetConfig(env: NodeJS.ProcessEnv): FaucetConfig | undefined {
  const secret = env["FAUCET_SECRET"]?.trim();
  if (!secret) return undefined;
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new ConfigError("FAUCET_SECRET is not a Stellar secret key");
  const perClaim = usdcAmount(env, "FAUCET_USDC_PER_CLAIM", "25", 100);
  const perDay = usdcAmount(env, "FAUCET_USDC_PER_DAY", "500", 10_000);
  if (perDay < perClaim) throw new ConfigError("FAUCET_USDC_PER_DAY must be at least FAUCET_USDC_PER_CLAIM");
  return { signer: Keypair.fromSecret(secret), perClaim, perDay };
}

export function readCctpConfig(env: NodeJS.ProcessEnv): CctpConfig | undefined {
  const relayer = env["CCTP_RELAYER_SECRET"]?.trim();
  if (!relayer) return undefined;
  if (!StrKey.isValidEd25519SecretSeed(relayer)) throw new ConfigError("CCTP_RELAYER_SECRET is not a Stellar secret key");
  const irisUrl = (env["CCTP_IRIS_URL"]?.trim() || "https://iris-api-sandbox.circle.com").replace(/\/+$/, "");
  url("CCTP_IRIS_URL", irisUrl);
  if (new URL(irisUrl).hostname === "iris-api.circle.com") throw new ConfigError("CCTP_IRIS_URL points at Circle's mainnet attestation API; Payline runs on testnet only");
  const feeRaw = env["CCTP_MAX_FEE_USDC"]?.trim() || "0.0005";
  if (!/^[0-9]{1,6}(\.[0-9]{1,6})?$/.test(feeRaw)) throw new ConfigError("CCTP_MAX_FEE_USDC must be a USDC amount with at most 6 decimals");
  const [whole = "0", fraction = ""] = feeRaw.split(".");
  const maxFeeUnits = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
  const finalityRaw = env["CCTP_MIN_FINALITY"]?.trim() || "2000";
  if (finalityRaw !== "1000" && finalityRaw !== "2000") throw new ConfigError("CCTP_MIN_FINALITY must be 2000 (Standard) or 1000 (Fast)");
  return { relayer: Keypair.fromSecret(relayer), irisUrl, maxFeeUnits, minFinality: Number(finalityRaw) };
}

export function readDemoPayrollConfig(env: NodeJS.ProcessEnv): DemoPayrollConfig | undefined {
  const secret = env["API_DEMO_PAYROLL_SECRET"]?.trim();
  if (!secret) return undefined;
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new ConfigError("API_DEMO_PAYROLL_SECRET is not a Stellar secret key");
  const grossRaw = env["API_DEMO_PAYROLL_GROSS_USDC"]?.trim() || "1";
  const gross = /^([0-9]{1,4})(?:\.([0-9]{1,7}))?$/.exec(grossRaw);
  const grossUsdc = gross ? BigInt(gross[1] ?? "0") * 10_000_000n + BigInt((gross[2] ?? "").padEnd(7, "0")) : 0n;
  if (grossUsdc <= 0n || grossUsdc > 100n * 10_000_000n) throw new ConfigError("API_DEMO_PAYROLL_GROSS_USDC must be a USDC amount above 0 and at most 100");
  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim() || String(fallback);
    const value = Number(raw);
    if (!/^[0-9]+$/.test(raw) || value < min || value > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  return {
    treasury: Keypair.fromSecret(secret),
    grossUsdc,
    maxPayees: whole("API_DEMO_PAYROLL_MAX_PAYEES", 3, 1, 10),
    minIntervalMs: whole("API_DEMO_PAYROLL_MIN_INTERVAL_SECONDS", 300, 30, 86_400) * 1000,
    maxRunsPerDay: whole("API_DEMO_PAYROLL_MAX_RUNS_PER_DAY", 8, 1, 500),
  };
}

/** PayLine's own x402 facilitator: settles agents' payments in the API instead of at FACILITATOR_URL. */
export interface LocalFacilitatorConfig {
  /** A testnet account holding XLM only. It submits each payment and pays its network fee; it never holds USDC. */
  readonly signer: Keypair;
  /** The most network fee (resource fee and inclusion fee) one payment may cost the facilitator. */
  readonly maxFeeStroops: bigint;
  /** Most payments it settles in a UTC day, across every API copy (X402_FACILITATOR_MAX_SETTLES_PER_DAY, default 500). */
  readonly maxSettlesPerDay: number;
}

/**
 * X402_FACILITATOR_SECRET switches on PayLine's own facilitator. The public one
 * at x402.org refuses any payment whose fee is above 50,000 stroops, and while
 * testnet rent is high a signed USDC transfer costs about twice that.
 */
export function readLocalFacilitatorConfig(env: NodeJS.ProcessEnv): LocalFacilitatorConfig | undefined {
  const secret = env["X402_FACILITATOR_SECRET"]?.trim();
  if (!secret) return undefined;
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new ConfigError("X402_FACILITATOR_SECRET is not a Stellar secret key");
  const raw = env["X402_FACILITATOR_MAX_FEE_XLM"]?.trim() || "0.05";
  if (!/^[0-9]{1,3}(\.[0-9]{1,7})?$/.test(raw) || Number(raw) <= 0 || Number(raw) > 10) {
    throw new ConfigError("X402_FACILITATOR_MAX_FEE_XLM must be an XLM amount above 0 and at most 10");
  }
  const [whole = "0", fraction = ""] = raw.split(".");
  const perDay = env["X402_FACILITATOR_MAX_SETTLES_PER_DAY"]?.trim() || "500";
  if (!/^[0-9]{1,6}$/.test(perDay) || Number(perDay) < 1) throw new ConfigError("X402_FACILITATOR_MAX_SETTLES_PER_DAY must be a whole number from 1 to 999999");
  return { signer: Keypair.fromSecret(secret), maxFeeStroops: BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0")), maxSettlesPerDay: Number(perDay) };
}

export function readPasskeyConfig(env: NodeJS.ProcessEnv): PasskeyConfig | undefined {
  const relayer = env["PASSKEY_RELAYER_SECRET"]?.trim();
  if (!relayer) return undefined;
  if (!StrKey.isValidEd25519SecretSeed(relayer)) throw new ConfigError("PASSKEY_RELAYER_SECRET is not a Stellar secret key");
  const contract = (name: string) => {
    const value = required(env, name);
    if (!StrKey.isValidContract(value)) throw new ConfigError(`${name} is not a contract address (run pnpm deploy:treasury-kit)`);
    return value;
  };
  const accountWasmHash = required(env, "TREASURY_KIT_ACCOUNT_WASM_HASH").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(accountWasmHash)) throw new ConfigError("TREASURY_KIT_ACCOUNT_WASM_HASH must be 64 hex characters");
  const xlm = (name: string, fallback: string): bigint => {
    const raw = env[name]?.trim() || fallback;
    if (!/^[0-9]{1,6}(\.[0-9]{1,7})?$/.test(raw) || Number(raw) <= 0) throw new ConfigError(`${name} must be an XLM amount above zero`);
    const [whole = "0", fraction = ""] = raw.split(".");
    return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
  };
  return {
    dailyFeeStroopsPerUser: xlm("PASSKEY_RELAYER_DAILY_XLM_PER_USER", "10"),
    maxFeeStroopsPerCall: xlm("PASSKEY_RELAYER_MAX_FEE_XLM", "2"),
    totalDailyFeeStroops: xlm("PASSKEY_RELAYER_DAILY_XLM_TOTAL", "2000"),
    walletDeployMaxFeeStroops: xlm("PASSKEY_WALLET_DEPLOY_MAX_XLM", "150"),
    walletsPerIpDaily: wholeNumber(env, "PASSKEY_WALLETS_PER_IP_PER_DAY", 3, 1, 1000),
    relayer: Keypair.fromSecret(relayer),
    webauthnVerifier: contract("TREASURY_KIT_WEBAUTHN_VERIFIER"),
    thresholdPolicy: contract("TREASURY_KIT_THRESHOLD_POLICY"),
    spendingPolicy: contract("TREASURY_KIT_SPENDING_POLICY"),
    accountWasmHash,
  };
}
