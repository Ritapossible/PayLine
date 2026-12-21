import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { NombaCredentials } from "@payline/bank-rail";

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
  const file = resolve(root, ".env");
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
  const baseUrl = (env["ANCHOR_BASE_URL"]?.trim() || "http://localhost:8787").replace(/\/+$/, "");
  let homeDomain: string;
  try {
    homeDomain = new URL(baseUrl).host;
  } catch {
    throw new ConfigError("ANCHOR_BASE_URL is not a URL");
  }

  const nombaId = env["NOMBA_CLIENT_ID"]?.trim();
  const nombaSecret = env["NOMBA_CLIENT_SECRET"]?.trim();
  const nombaAccount = env["NOMBA_ACCOUNT_ID"]?.trim();
  const nombaParts = [nombaId, nombaSecret, nombaAccount].filter(Boolean).length;
  if (nombaParts !== 0 && nombaParts !== 3) throw new ConfigError("set all of NOMBA_CLIENT_ID, NOMBA_CLIENT_SECRET and NOMBA_ACCOUNT_ID, or none");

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
    // PORT is what hosting platforms such as Railway set; ANCHOR_PORT wins when both are set.
    port: integer(env, env["ANCHOR_PORT"]?.trim() ? "ANCHOR_PORT" : "PORT", 8787, 1, 65_535),
    baseUrl,
    homeDomain,
    sandboxAssumePaidAfterSeconds: integer(env, "SANDBOX_ASSUME_PAID_AFTER_SECONDS", 0, 0, 3600),
  };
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
    withFeed = { ...withProofs, rateFeed: { publisher, contractId: feedId, intervalMs: integer(env, "RATE_FEED_INTERVAL_MS", 600_000, 60_000, 3_600_000) } };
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
