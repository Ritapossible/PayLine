import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface McpConfig {
  /** The Payline API the tools call (no /v1). */
  readonly apiUrl: string;
  readonly port: number;
  readonly trustProxy: boolean;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

/** Loads the repository's .env (if present) without overriding variables already set. */
export function loadEnvFile(root: string): void {
  const file = resolve(root, ".env");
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
  const port = Number(env["MCP_PORT"]?.trim() || "8789");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError("MCP_PORT must be a port number");
  const trust = env["MCP_TRUST_PROXY"]?.trim() || "false";
  if (trust !== "true" && trust !== "false") throw new ConfigError("MCP_TRUST_PROXY must be true or false");
  return { apiUrl, port, trustProxy: trust === "true" };
}
