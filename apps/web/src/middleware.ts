import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, originOf } from "@/lib/csp";
import { validPrivyAppId } from "@/lib/privy-config";

/**
 * A fresh nonce and a strict Content-Security-Policy for sign-in and the
 * dashboard, where the session lives. Next.js reads the nonce from the request
 * header and puts it on every script it renders; the reload-to-top script is
 * allowed by its hash. Every other page gets its policy from next.config.ts.
 */
export function middleware(request: NextRequest) {
  const dev = process.env.NODE_ENV !== "production";
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp({
    // Dot form on purpose: Next.js inlines process.env.X at build time (next.config.ts env and
    // NEXT_PUBLIC_*), and the edge runtime has no other copy of these values.
    apiOrigin: originOf(process.env.NEXT_PUBLIC_PAYLINE_API_URL) ?? (dev ? "http://localhost:8788" : null),
    privy: Boolean(validPrivyAppId(process.env.NEXT_PUBLIC_PRIVY_APP_ID)),
    reloadScriptHash: process.env.CSP_RELOAD_SCRIPT_HASH ?? "",
    nonce,
    dev,
  });
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", csp);
  return response;
}

export const config = {
  matcher: ["/app", "/app/:path*", "/sign-in"],
};
