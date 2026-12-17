/**
 * Response helpers for the /api/demo/live routes. Unlike the sample routes,
 * these are same-origin only: the send route spends test USDC, so it answers
 * no cross-site callers and caches nothing.
 */
import { readLiveDemoSettings, maskAccount, type LiveDemoSettings } from "./config";

const HEADERS = { "Cache-Control": "no-store", "X-Payline-Live": "testnet" } as const;

export function liveJson(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...HEADERS, ...extra } });
}

export function liveError(code: string, message: string, status: number, extra: Record<string, string> = {}): Response {
  return liveJson({ error: { code, message } }, status, extra);
}

export const PAYOUT_ID = /^po_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The visitor's address as the host reports it; "unknown" if it reports none. */
export function visitorKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

/** True when a browser request comes from this site (or from no page at all, as from curl). */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return request.headers.get("sec-fetch-site") !== "cross-site";
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

export function settings(): LiveDemoSettings {
  return readLiveDemoSettings(process.env);
}

export { maskAccount };
