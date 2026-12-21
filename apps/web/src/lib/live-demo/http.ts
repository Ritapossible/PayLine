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

/**
 * The visitor's address for rate limits. Vercel sets x-real-ip to the
 * client's address and overwrites anything the client sent; elsewhere the
 * right-most x-forwarded-for entry is the one the nearest trusted proxy added.
 * The first x-forwarded-for entry is whatever the client chose, so it is
 * never used.
 */
export function visitorKey(request: Request): string {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const hops = request.headers.get("x-forwarded-for")?.split(",").map((h) => h.trim()).filter(Boolean) ?? [];
  return hops.at(-1) ?? "unknown";
}

/**
 * True only for a browser request from a page on this site: an Origin header
 * naming this host. A request with no Origin (curl, a script) is refused; a
 * browser always sends Origin on a POST.
 */
export function fromThisSite(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = [new URL(request.url).host, request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()].filter(Boolean);
  return hosts.includes(host);
}

export function settings(): LiveDemoSettings {
  return readLiveDemoSettings(process.env);
}

export { maskAccount };
