import type { components, webhooks } from "./schema.js";

export type WebhookEventType = components["schemas"]["WebhookEvent"];
export type WebhookEvent = NonNullable<webhooks["payoutEvent"]["post"]["requestBody"]>["content"]["application/json"];

/** Payline refuses deliveries older than this, and so should a receiver. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export class WebhookSignatureError extends Error {
  override readonly name = "WebhookSignatureError";
}

export interface VerifyWebhookInput {
  /** The endpoint secret shown when the endpoint was created. */
  secret: string;
  /** The `Payline-Signature` header: `t=<unix>,v1=<hex>`. */
  signature: string | null | undefined;
  /** The raw request body, exactly as received. A re-serialised object will not match. */
  body: string | Uint8Array;
  /** Seconds; defaults to 300. */
  toleranceSeconds?: number;
  /** Unix seconds; defaults to now. */
  now?: number;
}

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * Checks a webhook delivery and returns its event. Throws WebhookSignatureError
 * when the signature is missing, malformed, wrong or older than the tolerance.
 * Uses Web Crypto, so it runs in Node 20+, Deno, Bun, browsers and edge runtimes.
 * Events can arrive twice: de-duplicate on `event.id`.
 */
export async function verifyWebhook(input: VerifyWebhookInput): Promise<WebhookEvent> {
  const fields = new Map<string, string>();
  for (const part of (input.signature ?? "").split(",")) {
    const at = part.indexOf("=");
    if (at > 0) fields.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  const t = fields.get("t") ?? "";
  const v1 = fields.get("v1") ?? "";
  if (!/^[0-9]{1,12}$/.test(t) || !/^[0-9a-f]{64}$/.test(v1)) throw new WebhookSignatureError("missing or malformed Payline-Signature header");
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(t)) > (input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS)) {
    throw new WebhookSignatureError("signature timestamp is outside the tolerance");
  }
  const raw = typeof input.body === "string" ? encoder.encode(input.body) : input.body;
  const key = await crypto.subtle.importKey("raw", encoder.encode(input.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  // subtle.verify compares in constant time.
  const ok = await crypto.subtle.verify("HMAC", key, hexToBytes(v1), concat(encoder.encode(`${t}.`), raw));
  if (!ok) throw new WebhookSignatureError("signature does not match");
  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new WebhookSignatureError("body is not JSON");
  }
  return event as WebhookEvent;
}
