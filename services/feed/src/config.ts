/**
 * The feed service's settings. It holds one key, the naira feed's publisher,
 * and nothing else: no database, no anchor, settler or treasury key. On the
 * server it runs as its own container with its own env file (secrets/feed.env),
 * so the anchor never holds the key that writes the price it is checked against.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { DEFAULT_MAX_SOURCE_GAP_BPS } from "@payline/stellar";

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export interface FeedConfig {
  readonly publisher: Keypair;
  readonly contractId: string;
  /** The registry that reads this feed: checked at start, when set. */
  readonly registryId?: string;
  readonly intervalMs: number;
  readonly maxSourceGapBps: number;
}

/** Keys that must never be the publisher, when they are in the same env (development's single .env). */
const OTHER_KEYS = ["ANCHOR_SECRET", "SETTLER_SECRET", "SEP10_SIGNING_SECRET", "TREASURY_SECRET", "REGISTRY_ADMIN_SECRET", "X402_FACILITATOR_SECRET"] as const;

export function loadEnvFile(root: string): void {
  const name = process.env["PAYLINE_ENV"]?.trim();
  if (name && !/^[a-z][a-z0-9-]{0,30}$/.test(name)) throw new Error("PAYLINE_ENV must be a short lowercase name such as hosted");
  const file = resolve(root, name ? `.env.${name}` : ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function contract(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  if (value && !StrKey.isValidContract(value)) throw new ConfigError(`${name} is not a contract address`);
  return value || undefined;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): FeedConfig {
  const secret = env["RATE_FEED_SECRET"]?.trim();
  if (!secret) throw new ConfigError("RATE_FEED_SECRET is not set");
  let publisher: Keypair;
  try {
    publisher = Keypair.fromSecret(secret);
  } catch {
    throw new ConfigError("RATE_FEED_SECRET is not a Stellar secret key");
  }
  for (const name of OTHER_KEYS) {
    const other = env[name]?.trim();
    if (other && other === secret) throw new ConfigError(`RATE_FEED_SECRET must be its own key, not ${name}`);
  }
  const contractId = contract(env, "RATE_FEED_CONTRACT_ID");
  if (!contractId) throw new ConfigError("RATE_FEED_CONTRACT_ID is not set");
  const registryId = contract(env, "PAYLINE_CONTRACT_ID");
  return {
    publisher,
    contractId,
    ...(registryId ? { registryId } : {}),
    intervalMs: integer(env, "RATE_FEED_INTERVAL_MS", 1_800_000, 60_000, 3_600_000),
    // Well inside the registry's own bands (500 bps), so a split between sources never reaches the chain.
    maxSourceGapBps: integer(env, "RATE_FEED_MAX_SOURCE_GAP_BPS", DEFAULT_MAX_SOURCE_GAP_BPS, 10, 400),
  };
}

/** What the registry says about this feed and its own keys. */
export interface RegistryView {
  readonly anchor: string;
  readonly settler: string;
  readonly admin?: string;
  readonly rate_guard?: { readonly ngn: { readonly contract: string } } | null;
}

/** Refuses a feed the registry does not read, or a publisher that is one of the registry's own keys. */
export function checkAgainstRegistry(config: FeedConfig, registry: RegistryView): void {
  const problems: string[] = [];
  const guard = registry.rate_guard;
  if (!guard) problems.push("the registry has no rate guard");
  else if (guard.ngn.contract !== config.contractId) problems.push("RATE_FEED_CONTRACT_ID is not the naira feed the registry reads");
  const me = config.publisher.publicKey();
  if ([registry.anchor, registry.settler, registry.admin].includes(me)) problems.push("RATE_FEED_SECRET is one of the registry's own keys");
  if (problems.length) throw new ConfigError(`refusing to start: ${problems.join("; ")}`);
}
