import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface McpConfig {
  /** The Payline API the tools call (no /v1). */
  readonly apiUrl: string;
  readonly port: number;
  /** false, true (leftmost forwarded address) or a number of proxy hops to trust (1 behind Railway and the like). */
  readonly trustProxy: boolean | number;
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

export function readConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  if ((env["STELLAR_NETWORK"] ?? "testnet") !== "testnet") throw new ConfigError("Payline runs on Stellar testnet only");
  const apiUrl = (env["PAYLINE_API_URL"]?.trim() || env["API_BASE_URL"]?.trim() || "http://localhost:8788").replace(/\/+$/, "");
  try {
    new URL(apiUrl);
  } catch {
    throw new ConfigError("PAYLINE_API_URL is not a URL");
  }
  // PORT is what hosting platforms such as Railway set; MCP_PORT wins when both are set.
  const port = Number(env["MCP_PORT"]?.trim() || env["PORT"]?.trim() || "8789");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError("MCP_PORT must be a port number");
  const trust = env["MCP_TRUST_PROXY"]?.trim() || "false";
  let trustProxy: boolean | number;
  if (trust === "true" || trust === "false") trustProxy = trust === "true";
  else if (/^[0-9]+$/.test(trust) && Number(trust) >= 1 && Number(trust) <= 10) trustProxy = Number(trust);
  else throw new ConfigError("MCP_TRUST_PROXY must be false, true, or a number of proxy hops from 1 to 10");
  return { apiUrl, port, trustProxy };
}
