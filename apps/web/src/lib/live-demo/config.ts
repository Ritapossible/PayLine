/**
 * Server-side settings for the live testnet step on /demo. Read from the
 * environment on every request. Only the /api/demo/live routes read them,
 * and what they send the browser never includes the payer's secret.
 *
 * The live step is off until all of these are set:
 *   PAYLINE_API_URL (or NEXT_PUBLIC_PAYLINE_API_URL)  the hosted PayLine API
 *   LIVE_DEMO_PAYER_SECRET     S... testnet wallet holding test USDC (pnpm setup:testnet makes it)
 *   LIVE_DEMO_BANK_CODE        bank of the sandbox account the demo pays
 *   LIVE_DEMO_ACCOUNT_NUMBER   10-digit sandbox account the demo pays
 * Optional: LIVE_DEMO_MIN_NGN (default 1000), LIVE_DEMO_MAX_NGN (default 2000),
 * LIVE_DEMO_MAX_USDC (default 5, the most the payer signs for one payout),
 * LIVE_DEMO_DAILY_CAP (default 50, live payouts a day per server instance; the API's
 * AGENT_CAP_PER_DAY_NGN is the durable daily limit on the wallet across all instances),
 * LIVE_DEMO_TOKEN_SECRET (32+ characters; signs the short-lived send token,
 * otherwise a key derived from the payer secret is used),
 * LIVE_DEMO_DISABLED=1 to switch it off without removing the key.
 */

/** PayLine's own cap for an agent payout over x402 (see API.md); the demo never asks for more. */
export const API_AGENT_CAP_NGN = 50_000;

export interface LiveDemoConfig {
  readonly apiUrl: string;
  readonly payerSecret: string;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly minNgn: number;
  readonly maxNgn: number;
  readonly maxUsdc: string;
  readonly dailyCap: number;
}

export type LiveDemoOff = "disabled" | "no_api" | "no_payer" | "no_account" | "bad_config";

export type LiveDemoSettings = { readonly enabled: true; readonly config: LiveDemoConfig } | { readonly enabled: false; readonly reason: LiveDemoOff; readonly detail: string };

type Env = Readonly<Record<string, string | undefined>>;

const SECRET = /^S[A-Z2-7]{55}$/;
const BANK_CODE = /^[0-9]{3,6}$/;
const ACCOUNT = /^[0-9]{10}$/;
const USDC = /^[0-9]{1,6}(\.[0-9]{1,7})?$/;

function wholeNaira(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]{1,7}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/** The hosted API's base URL from PAYLINE_API_URL or NEXT_PUBLIC_PAYLINE_API_URL: https, or http on localhost. */
export function apiUrl(env: Env): string | null {
  const raw = (env.PAYLINE_API_URL ?? env.NEXT_PUBLIC_PAYLINE_API_URL ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function readLiveDemoSettings(env: Env = process.env): LiveDemoSettings {
  if (env.LIVE_DEMO_DISABLED === "1") return { enabled: false, reason: "disabled", detail: "The live step is switched off." };
  const api = apiUrl(env);
  if (!api) return { enabled: false, reason: "no_api", detail: "The PayLine API is not hosted yet." };
  const payerSecret = env.LIVE_DEMO_PAYER_SECRET?.trim() ?? "";
  if (!payerSecret) return { enabled: false, reason: "no_payer", detail: "No demo wallet is set up." };
  if (!SECRET.test(payerSecret)) return { enabled: false, reason: "bad_config", detail: "LIVE_DEMO_PAYER_SECRET is not a Stellar secret key." };
  const bankCode = env.LIVE_DEMO_BANK_CODE?.trim() ?? "";
  const accountNumber = env.LIVE_DEMO_ACCOUNT_NUMBER?.trim() ?? "";
  if (!bankCode || !accountNumber) return { enabled: false, reason: "no_account", detail: "No sandbox bank account is set for the demo." };
  if (!BANK_CODE.test(bankCode) || !ACCOUNT.test(accountNumber)) return { enabled: false, reason: "bad_config", detail: "The demo bank code or account number is malformed." };
  const minNgn = wholeNaira(env.LIVE_DEMO_MIN_NGN, 1_000);
  const maxNgn = wholeNaira(env.LIVE_DEMO_MAX_NGN, 2_000);
  if (minNgn === null || maxNgn === null || minNgn < 100 || maxNgn < minNgn || maxNgn > API_AGENT_CAP_NGN) {
    return { enabled: false, reason: "bad_config", detail: `The demo limits must satisfy 100 <= min <= max <= ${API_AGENT_CAP_NGN}.` };
  }
  const maxUsdc = env.LIVE_DEMO_MAX_USDC?.trim() || "5";
  if (!USDC.test(maxUsdc)) return { enabled: false, reason: "bad_config", detail: "LIVE_DEMO_MAX_USDC must be a USDC amount." };
  const capRaw = env.LIVE_DEMO_DAILY_CAP?.trim() || "50";
  if (!/^[0-9]{1,5}$/.test(capRaw) || Number(capRaw) < 1) return { enabled: false, reason: "bad_config", detail: "LIVE_DEMO_DAILY_CAP must be a whole number of payouts, 1 or more." };
  const tokenSecret = env.LIVE_DEMO_TOKEN_SECRET?.trim() ?? "";
  if (tokenSecret && tokenSecret.length < 32) return { enabled: false, reason: "bad_config", detail: "LIVE_DEMO_TOKEN_SECRET must be at least 32 characters." };
  return { enabled: true, config: { apiUrl: api, payerSecret, bankCode, accountNumber, minNgn, maxNgn, maxUsdc, dailyCap: Number(capRaw) } };
}

/** "0554772814" as "******2814", the way the API shows account numbers. */
export function maskAccount(accountNumber: string): string {
  return `${"*".repeat(Math.max(0, accountNumber.length - 4))}${accountNumber.slice(-4)}`;
}
