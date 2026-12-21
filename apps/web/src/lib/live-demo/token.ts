import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A short-lived token that GET /api/demo/live hands the page and the send
 * route asks for, so a script has to load the status first and can't replay
 * a token for long. It is signed with LIVE_DEMO_TOKEN_SECRET, or with a key
 * derived one-way from the payer secret, and never reveals either.
 */
export const TOKEN_TTL_MS = 10 * 60_000;

type Env = Readonly<Record<string, string | undefined>>;

export function tokenKey(env: Env): Buffer | null {
  const own = env.LIVE_DEMO_TOKEN_SECRET?.trim();
  if (own && own.length >= 32) return Buffer.from(own, "utf8");
  const payer = env.LIVE_DEMO_PAYER_SECRET?.trim();
  if (!payer) return null;
  return createHmac("sha256", payer).update("payline-live-demo-token-v1").digest();
}

function sign(key: Buffer, body: string): string {
  return createHmac("sha256", key).update(body).digest("base64url");
}

export function issueToken(key: Buffer, now = Date.now()): string {
  const body = `${now + TOKEN_TTL_MS}.${randomBytes(12).toString("base64url")}`;
  return `${body}.${sign(key, body)}`;
}

export function checkToken(key: Buffer, token: string | null, now = Date.now()): "ok" | "missing" | "expired" | "invalid" {
  if (!token) return "missing";
  const parts = token.split(".");
  if (parts.length !== 3) return "invalid";
  const [expires, nonce, mac] = parts as [string, string, string];
  const expected = Buffer.from(sign(key, `${expires}.${nonce}`));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "invalid";
  const at = Number(expires);
  if (!Number.isSafeInteger(at) || at > now + TOKEN_TTL_MS) return "invalid";
  return at < now ? "expired" : "ok";
}
