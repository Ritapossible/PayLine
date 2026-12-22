/**
 * Writes the VPS's env files from .env.hosted (the hosted demo's own keys and
 * contracts), so nothing is copied by hand:
 *
 *   deploy/vps/secrets/postgres.env   database passwords (made once, kept)
 *   deploy/vps/secrets/anchor.env     the anchor
 *   deploy/vps/secrets/feed.env       the naira feed publisher (its key only)
 *   deploy/vps/secrets/api.env        the API, with the demo payroll on
 *   deploy/vps/secrets/mcp.env        the MCP server (no secrets)
 *   deploy/vps/secrets/vercel.env     the web app's variables, to paste into Vercel
 *
 * The folder is git-ignored and every file is owner-only. Values are never
 * printed. Copy the folder to the server (see DEPLOY.md, "VPS").
 *
 * Refuses to run on the development .env: the hosted demo has its own registry
 * whose admin is not the treasury, so the API's demo key can only pay.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { ENV_FILE, ROOT, paylineEnv } from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const DOMAIN = process.env["PAYLINE_DOMAIN"]?.trim() || "payline.r3ta.xyz";
const WEB = `https://${DOMAIN}`;
const API = `https://api.${DOMAIN}`;
const ANCHOR = `https://anchor.${DOMAIN}`;
const OUT = resolve(ROOT, "deploy/vps/secrets");

if (paylineEnv() !== "hosted") throw new Error("run this as PAYLINE_ENV=hosted pnpm hosted:env (it reads .env.hosted)");
const env = new EnvFile(ENV_FILE);
const need = (key: string) => env.require(key);
const optional = (key: string) => env.get(key);
const pub = (key: string) => Keypair.fromSecret(need(key)).publicKey();

// The checks the API makes at start, made here first.
if (!optional("REGISTRY_ADMIN_SECRET") || pub("REGISTRY_ADMIN_SECRET") === pub("TREASURY_SECRET")) {
  throw new Error("the hosted registry needs its own admin: run PAYLINE_ENV=hosted pnpm setup:testnet and deploy:registry");
}
const distinct = ["ANCHOR_SECRET", "SETTLER_SECRET", "SEP10_SIGNING_SECRET", "RATE_FEED_SECRET"].map(pub);
if (new Set(distinct).size !== distinct.length) throw new Error("ANCHOR_SECRET, SETTLER_SECRET, SEP10_SIGNING_SECRET and RATE_FEED_SECRET must be different keys");

mkdirSync(OUT, { recursive: true, mode: 0o700 });
const write = (name: string, values: Record<string, string | undefined>, note: string) => {
  const lines = [`# ${note}`, "# Written by pnpm hosted:env from .env.hosted. Never commit; owner-only.", ""];
  for (const [k, v] of Object.entries(values)) if (v !== undefined && v !== "") lines.push(`${k}=${v}`);
  const file = resolve(OUT, name);
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`wrote deploy/vps/secrets/${name} (${Object.values(values).filter(Boolean).length} variables)`);
};

// Database passwords: made once and kept, since Postgres keeps the first ones it was given.
const pgFile = resolve(OUT, "postgres.env");
const pg = new EnvFile(pgFile);
const dbPassword = pg.get("PAYLINE_DB_PASSWORD") ?? randomBytes(24).toString("hex");
if (!existsSync(pgFile)) {
  write("postgres.env", { POSTGRES_PASSWORD: randomBytes(24).toString("hex"), PAYLINE_DB_PASSWORD: dbPassword }, "Postgres (docker compose service postgres)");
} else {
  console.log("kept deploy/vps/secrets/postgres.env");
}
const databaseUrl = `postgres://payline:${dbPassword}@postgres:5432/payline`;

const shared = { DATABASE_URL: databaseUrl, PAYLINE_CONTRACT_ID: need("PAYLINE_CONTRACT_ID"), USDC_ISSUER: need("USDC_ISSUER"), STELLAR_RPC_URL: optional("STELLAR_RPC_URL") };

write(
  "anchor.env",
  {
    ...shared,
    ANCHOR_PORT: "8787",
    ANCHOR_BASE_URL: ANCHOR,
    ANCHOR_TRUST_PROXY: "1",
    ANCHOR_API_CLIENTS: pub("API_ANCHOR_CLIENT_SECRET"),
    ANCHOR_SECRET: need("ANCHOR_SECRET"),
    SETTLER_SECRET: need("SETTLER_SECRET"),
    SEP10_SIGNING_SECRET: need("SEP10_SIGNING_SECRET"),
    SEP10_JWT_SECRET: need("SEP10_JWT_SECRET"),
    BANK_REF_SECRET: need("BANK_REF_SECRET"),
    PROOF_SECRET: optional("PROOF_SECRET"),
    // Bank proofs stay off on the hosted demo: each zkTLS proof is a paid Reclaim verification.
    // Nomba's public sandbox takes a transfer but can never report it paid. Without real Nomba
    // credentials, the hosted demo marks an accepted transfer paid after two minutes, recorded as
    // sandbox-assumed (never as a bank confirmation), so payslips and receipts reach "paid".
    ...(optional("NOMBA_CLIENT_ID")
      ? {}
      : { SANDBOX_ASSUME_PAID_AFTER_SECONDS: optional("SANDBOX_ASSUME_PAID_AFTER_SECONDS") ?? "120", ANCHOR_ALLOW_SANDBOX_ASSUME_PAID: "true" }),
  },
  "The anchor (docker compose service anchor)",
);

// The naira feed's key lives only here, in its own container: never in the anchor's env (it refuses it).
write(
  "feed.env",
  {
    RATE_FEED_SECRET: need("RATE_FEED_SECRET"),
    RATE_FEED_CONTRACT_ID: need("RATE_FEED_CONTRACT_ID"),
    PAYLINE_CONTRACT_ID: need("PAYLINE_CONTRACT_ID"),
    RATE_FEED_INTERVAL_MS: optional("RATE_FEED_INTERVAL_MS"),
    RATE_FEED_MAX_SOURCE_GAP_BPS: optional("RATE_FEED_MAX_SOURCE_GAP_BPS"),
  },
  "The naira feed publisher (docker compose service feed); its one key can only publish prices",
);

write(
  "api.env",
  {
    ...shared,
    API_PORT: "8788",
    API_BASE_URL: API,
    ANCHOR_URL: ANCHOR,
    API_TRUST_PROXY: "1",
    API_CORS_ORIGINS: WEB,
    API_SEP10_SIGNING_SECRET: need("API_SEP10_SIGNING_SECRET"),
    API_SESSION_SECRET: need("API_SESSION_SECRET"),
    API_ANCHOR_CLIENT_SECRET: need("API_ANCHOR_CLIENT_SECRET"),
    API_ACCOUNT_REF_SECRET: need("API_ACCOUNT_REF_SECRET"),
    API_WEBHOOK_SECRET: need("API_WEBHOOK_SECRET"),
    FACILITATOR_URL: optional("FACILITATOR_URL"),
    FAUCET_USDC_PER_CLAIM: optional("FAUCET_USDC_PER_CLAIM"),
    FAUCET_USDC_PER_DAY: optional("FAUCET_USDC_PER_DAY"),
    AGENT_CAP_PER_PAYMENT_NGN: optional("AGENT_CAP_PER_PAYMENT_NGN"),
    AGENT_CAP_PER_DAY_NGN: optional("AGENT_CAP_PER_DAY_NGN"),
    PROOF_SECRET: optional("PROOF_SECRET"),
    PRIVY_APP_ID: optional("PRIVY_APP_ID"),
    CCTP_RELAYER_SECRET: optional("CCTP_RELAYER_SECRET"),
    PASSKEY_RELAYER_SECRET: optional("PASSKEY_RELAYER_SECRET"),
    PASSKEY_RELAYER_DAILY_XLM_PER_USER: optional("PASSKEY_RELAYER_DAILY_XLM_PER_USER"),
    PASSKEY_RELAYER_MAX_FEE_XLM: optional("PASSKEY_RELAYER_MAX_FEE_XLM"),
    PASSKEY_RELAYER_DAILY_XLM_TOTAL: optional("PASSKEY_RELAYER_DAILY_XLM_TOTAL"),
    PASSKEY_WALLET_DEPLOY_MAX_XLM: optional("PASSKEY_WALLET_DEPLOY_MAX_XLM"),
    PASSKEY_WALLETS_PER_IP_PER_DAY: optional("PASSKEY_WALLETS_PER_IP_PER_DAY"),
    TREASURY_KIT_WEBAUTHN_VERIFIER: optional("TREASURY_KIT_WEBAUTHN_VERIFIER"),
    TREASURY_KIT_THRESHOLD_POLICY: optional("TREASURY_KIT_THRESHOLD_POLICY"),
    TREASURY_KIT_SPENDING_POLICY: optional("TREASURY_KIT_SPENDING_POLICY"),
    TREASURY_KIT_ACCOUNT_WASM_HASH: optional("TREASURY_KIT_ACCOUNT_WASM_HASH"),
    // The hosted registry's treasury, never its admin: it can only pay the seeded team.
    API_DEMO_PAYROLL_SECRET: need("TREASURY_SECRET"),
  },
  "The API (docker compose service api)",
);

write("mcp.env", { MCP_PORT: "8789", PAYLINE_API_URL: API, MCP_TRUST_PROXY: "1" }, "The MCP server (docker compose service mcp); it holds no key");

write(
  "vercel.env",
  {
    NEXT_PUBLIC_PAYLINE_API_URL: API,
    PAYLINE_API_URL: API,
    NEXT_PUBLIC_PRIVY_APP_ID: optional("PRIVY_APP_ID"),
    LIVE_DEMO_PAYER_SECRET: need("LIVE_DEMO_PAYER_SECRET"),
    LIVE_DEMO_BANK_CODE: optional("LIVE_DEMO_BANK_CODE") ?? "058",
    LIVE_DEMO_ACCOUNT_NUMBER: optional("LIVE_DEMO_ACCOUNT_NUMBER") ?? "0554772814",
  },
  "The web app's variables for Vercel (Project, Settings, Environment Variables). LIVE_DEMO_PAYER_SECRET is server-only: no NEXT_PUBLIC_ prefix",
);
console.log("copy deploy/vps to the server: see DEPLOY.md, \"VPS\"");
