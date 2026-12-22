import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { NombaCredentials } from "@payline/bank-rail";
import { ANCHOR_LIMITS } from "./http/limits.js";

export interface AnchorConfig {
  readonly databaseUrl: string;
  readonly anchor: Keypair;
  readonly settler: Keypair;
  readonly contractId: string;
  readonly usdcIssuer: string;
  readonly bankRefSecret: string;
  readonly spreadBps: number;
  readonly quoteTtlSeconds: number;
  readonly pollIntervalMs: number;
  /** /health fails (503) on the worker's process once no worker stage has finished for this long. */
  readonly workerStaleMs: number;
  readonly sep10SigningKey: Keypair;
  readonly sep10JwtSecret: string;
  /** SEP-10 accounts of Payline's API (ANCHOR_API_CLIENTS): the only callers of the private routes. */
  readonly apiClients: readonly string[];
  /** Bank-calling requests per minute for each API client account (ANCHOR_API_CLIENT_PER_MINUTE). */
  readonly apiClientPerMinute: number;
  /** ANCHOR_TRUST_PROXY: how far to believe X-Forwarded-For for rate limits. */
  readonly trustProxy: boolean | number | readonly string[];
  /** Days unused quotes, SEP-38 quotes and SEP transactions that never got a payout are kept (0: forever). */
  readonly retentionDays: number;
  readonly port: number;
  /** Public base URL; its host is the SEP-10 home domain. */
  readonly baseUrl: string;
  readonly homeDomain: string;
  readonly nomba?: NombaCredentials;
  /** Sandbox only, off (0) by default: treat accepted transfers as paid after this many seconds (see sandbox.ts). */
  readonly sandboxAssumePaidAfterSeconds: number;
  /**
   * Off unless set: the key paid payouts' private-receipt secrets are derived
   * from. The settler then commits each paid receipt to the contract's
   * private-receipt tree, and the API (with the same key) can prove it.
   */
  readonly proofSecret?: string;
  /**
   * Off unless set: publishes the naira's market price to Payline's SEP-40 feed
   * (docs/ORACLE.md) with its own key, which can do nothing else.
   */
  readonly rateFeed?: { readonly publisher: Keypair; readonly contractId: string; readonly intervalMs: number };
  /**
   * Off unless set: Nomba transfers go through Reclaim's zkTLS attestor, and
   * each accepted transfer's signed claim is checked on chain by
   * payline_bank_proof (docs/BANK_PROOF.md).
   */
  readonly bankProof?: { readonly reclaimOrgToken: string; readonly contractId: string };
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

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function secretKey(env: NodeJS.ProcessEnv, name: string): Keypair {
  const value = required(env, name);
  if (!StrKey.isValidEd25519SecretSeed(value)) throw new ConfigError(`${name} is not a Stellar secret key`);
  return Keypair.fromSecret(value);
}

/**
 * ANCHOR_TRUST_PROXY, as the API's API_TRUST_PROXY: false; a number of proxy
 * hops (1 behind one platform proxy such as Railway's, so a forged
 * X-Forwarded-For changes nothing); a list of proxy addresses or CIDR ranges;
 * or true, which believes the leftmost forwarded address.
 */
export function parseTrustProxy(raw: string): boolean | number | readonly string[] {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^[0-9]+$/.test(raw)) {
    const hops = Number(raw);
    if (hops < 1 || hops > 10) throw new ConfigError("ANCHOR_TRUST_PROXY hops must be from 1 to 10 (use false for none)");
    return hops;
  }
  const list = raw.split(",").map((a) => a.trim()).filter(Boolean);
  if (!list.length || !list.every((a) => /^[0-9a-fA-F:.]+(\/[0-9]{1,3})?$/.test(a))) {
    throw new ConfigError("ANCHOR_TRUST_PROXY must be false, a number of proxy hops, a comma-separated list of IP addresses or CIDR ranges, or true");
  }
  return list;
}

/** Railway, or NODE_ENV=production: the anchor is on a host, not a laptop. */
const hosted = (env: NodeJS.ProcessEnv) => env["NODE_ENV"] === "production" || Boolean(env["RAILWAY_ENVIRONMENT"]?.trim());

/**
 * ANCHOR_API_CLIENTS: the G... keys the API signs in with. When unset off a
 * host and the API's own API_ANCHOR_CLIENT_SECRET is in the same environment
 * (one .env for local development), its public key is used. Otherwise the
 * anchor refuses to start: without it Payline's API could not use the anchor.
 */
function apiClients(env: NodeJS.ProcessEnv): string[] {
  const listed = (env["ANCHOR_API_CLIENTS"] ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  for (const key of listed) if (!StrKey.isValidEd25519PublicKey(key)) throw new ConfigError(`ANCHOR_API_CLIENTS: ${key.slice(0, 8)}... is not a G... public key`);
  if (listed.length) return listed;
  // Only on a laptop: on a host the anchor should not hold the API's secret at all.
  const local = hosted(env) ? undefined : env["API_ANCHOR_CLIENT_SECRET"]?.trim();
  if (local && StrKey.isValidEd25519SecretSeed(local)) return [Keypair.fromSecret(local).publicKey()];
  throw new ConfigError("ANCHOR_API_CLIENTS is not set: list the public key (G...) of the API's API_ANCHOR_CLIENT_SECRET");
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AnchorConfig {
  if ((env["STELLAR_NETWORK"] ?? "testnet") !== "testnet") throw new ConfigError("Payline runs on Stellar testnet only");
  const contractId = required(env, "PAYLINE_CONTRACT_ID");
  if (!StrKey.isValidContract(contractId)) throw new ConfigError("PAYLINE_CONTRACT_ID is not a contract address");
  const usdcIssuer = required(env, "USDC_ISSUER");
  if (!StrKey.isValidEd25519PublicKey(usdcIssuer)) throw new ConfigError("USDC_ISSUER is not a G... address");
  const bankRefSecret = required(env, "BANK_REF_SECRET");
  if (Buffer.byteLength(bankRefSecret) < 32) throw new ConfigError("BANK_REF_SECRET must be at least 32 bytes");

  const sep10JwtSecret = required(env, "SEP10_JWT_SECRET");
  if (Buffer.byteLength(sep10JwtSecret) < 32) throw new ConfigError("SEP10_JWT_SECRET must be at least 32 bytes");
  const givenBaseUrl = env["ANCHOR_BASE_URL"]?.trim();
  // On a host the localhost default would make SEP-10's home domain wrong for every wallet, silently.
  if (!givenBaseUrl && hosted(env)) throw new ConfigError("ANCHOR_BASE_URL is not set: on a host it must be the anchor's public https URL");
  const baseUrl = (givenBaseUrl || "http://localhost:8787").replace(/\/+$/, "");
  let homeDomain: string;
  let publicHost: boolean;
  try {
    const parsed = new URL(baseUrl);
    homeDomain = parsed.host;
    publicHost = parsed.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  } catch {
    throw new ConfigError("ANCHOR_BASE_URL is not a URL");
  }

  const nombaId = env["NOMBA_CLIENT_ID"]?.trim();
  const nombaSecret = env["NOMBA_CLIENT_SECRET"]?.trim();
  const nombaAccount = env["NOMBA_ACCOUNT_ID"]?.trim();
  const nombaParts = [nombaId, nombaSecret, nombaAccount].filter(Boolean).length;
  if (nombaParts !== 0 && nombaParts !== 3) throw new ConfigError("set all of NOMBA_CLIENT_ID, NOMBA_CLIENT_SECRET and NOMBA_ACCOUNT_ID, or none");

  const sandboxAssumePaidAfterSeconds = integer(env, "SANDBOX_ASSUME_PAID_AFTER_SECONDS", 0, 0, 3600);
  if (sandboxAssumePaidAfterSeconds > 0) {
    // Assuming a transfer paid is only for the public sandbox, which cannot report status.
    if (nombaParts === 3) throw new ConfigError("SANDBOX_ASSUME_PAID_AFTER_SECONDS must be 0 when Nomba credentials are set: the bank reports real status");
    if (publicHost && env["ANCHOR_ALLOW_SANDBOX_ASSUME_PAID"]?.trim() !== "true") {
      throw new ConfigError("SANDBOX_ASSUME_PAID_AFTER_SECONDS is set on a public anchor; set ANCHOR_ALLOW_SANDBOX_ASSUME_PAID=true to confirm this sandbox-only setting");
    }
  }

  const config: AnchorConfig = {
    databaseUrl: required(env, "DATABASE_URL"),
    anchor: secretKey(env, "ANCHOR_SECRET"),
    settler: secretKey(env, "SETTLER_SECRET"),
    contractId,
    usdcIssuer,
    bankRefSecret,
    spreadBps: integer(env, "ANCHOR_SPREAD_BPS", 100, 0, 1000),
    quoteTtlSeconds: integer(env, "QUOTE_TTL_SECONDS", 300, 60, 3600),
    pollIntervalMs: integer(env, "ANCHOR_POLL_MS", 5000, 1000, 60_000),
    workerStaleMs: integer(env, "ANCHOR_WORKER_STALE_SECONDS", 600, 60, 86_400) * 1000,
    sep10SigningKey: secretKey(env, "SEP10_SIGNING_SECRET"),
    sep10JwtSecret,
    apiClients: apiClients(env),
    apiClientPerMinute: integer(env, "ANCHOR_API_CLIENT_PER_MINUTE", ANCHOR_LIMITS.bank_api_client, 60, 100_000),
    trustProxy: parseTrustProxy(env["ANCHOR_TRUST_PROXY"]?.trim() || "false"),
    retentionDays: integer(env, "ANCHOR_RETENTION_DAYS", 30, 0, 3650),
    // PORT is what hosting platforms such as Railway set; ANCHOR_PORT wins when both are set.
    port: integer(env, env["ANCHOR_PORT"]?.trim() ? "ANCHOR_PORT" : "PORT", 8787, 1, 65_535),
    baseUrl,
    homeDomain,
    sandboxAssumePaidAfterSeconds,
  };
  // Each key does one job; one leaked key must not do another's.
  const roles = [
    ["ANCHOR_SECRET", config.anchor],
    ["SETTLER_SECRET", config.settler],
    ["SEP10_SIGNING_SECRET", config.sep10SigningKey],
  ] as const;
  for (let i = 0; i < roles.length; i++) {
    for (let j = i + 1; j < roles.length; j++) {
      const [a, ka] = roles[i] ?? [];
      const [b, kb] = roles[j] ?? [];
      if (ka && kb && ka.publicKey() === kb.publicKey()) throw new ConfigError(`${a} and ${b} must be different keys`);
    }
  }
  const proofSecret = env["PROOF_SECRET"]?.trim();
  if (proofSecret && Buffer.byteLength(proofSecret) < 32) throw new ConfigError("PROOF_SECRET must be at least 32 bytes");
  if (proofSecret && proofSecret === bankRefSecret) throw new ConfigError("PROOF_SECRET must differ from BANK_REF_SECRET");
  const withProofs: AnchorConfig = proofSecret ? { ...config, proofSecret } : config;

  const feedSecret = env["RATE_FEED_SECRET"]?.trim();
  const feedId = env["RATE_FEED_CONTRACT_ID"]?.trim();
  if (Boolean(feedSecret) !== Boolean(feedId)) throw new ConfigError("set both RATE_FEED_SECRET and RATE_FEED_CONTRACT_ID, or neither");
  let withFeed = withProofs;
  if (feedSecret && feedId) {
    if (!StrKey.isValidContract(feedId)) throw new ConfigError("RATE_FEED_CONTRACT_ID is not a contract address");
    const publisher = secretKey(env, "RATE_FEED_SECRET");
    const shared = [config.anchor, config.settler, config.sep10SigningKey].some((k) => k.publicKey() === publisher.publicKey());
    if (shared) throw new ConfigError("RATE_FEED_SECRET must be its own key, not the anchor, settler or SEP-10 key");
    withFeed = { ...withProofs, rateFeed: { publisher, contractId: feedId, intervalMs: integer(env, "RATE_FEED_INTERVAL_MS", 1_800_000, 60_000, 3_600_000) } };
  }
  const orgToken = env["RECLAIM_ORG_SECRET"]?.trim();
  const proofContract = env["BANK_PROOF_CONTRACT_ID"]?.trim();
  if (Boolean(orgToken) !== Boolean(proofContract)) throw new ConfigError("set both RECLAIM_ORG_SECRET and BANK_PROOF_CONTRACT_ID, or neither");
  if (orgToken && proofContract) {
    if (!orgToken.startsWith("rorg_")) throw new ConfigError("RECLAIM_ORG_SECRET is not a Reclaim Builder org token (rorg_...)");
    if (!StrKey.isValidContract(proofContract)) throw new ConfigError("BANK_PROOF_CONTRACT_ID is not a contract address");
    withFeed = { ...withFeed, bankProof: { reclaimOrgToken: orgToken, contractId: proofContract } };
  }
  return nombaParts === 3
    ? { ...withFeed, nomba: { clientId: nombaId ?? "", clientSecret: nombaSecret ?? "", accountId: nombaAccount ?? "" } }
    : withFeed;
}
