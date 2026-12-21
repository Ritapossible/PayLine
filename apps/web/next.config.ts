import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { NextConfig } from "next";
import { buildCsp, originOf } from "./src/lib/csp";
import { validPrivyAppId } from "./src/lib/privy-config";
import { RELOAD_TO_TOP_SCRIPT } from "./src/lib/reload-to-top";

const dev = process.env.NODE_ENV !== "production";

/** The inline reload script's hash, so a strict policy can allow exactly that script. */
const RELOAD_SCRIPT_HASH = createHash("sha256").update(RELOAD_TO_TOP_SCRIPT).digest("base64");

/** Photos present in public/photos at build time; the rest load from Unsplash without a 404 first. */
function localPhotos(): string {
  try {
    return readdirSync(join(process.cwd(), "public", "photos"))
      .filter((f) => f.endsWith(".jpg"))
      .map((f) => f.slice(0, -4))
      .join(",");
  } catch {
    return "";
  }
}

const apiOrigin = originOf(process.env["NEXT_PUBLIC_PAYLINE_API_URL"]) ?? (dev ? "http://localhost:8788" : null);
const privy = Boolean(validPrivyAppId(process.env["NEXT_PUBLIC_PRIVY_APP_ID"]));

/** For prerendered pages, which can't carry a nonce. The middleware sets the stricter one on sign-in and the dashboard. */
const PUBLIC_CSP = buildCsp({ apiOrigin, privy, reloadScriptHash: RELOAD_SCRIPT_HASH, dev });

const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  // Browsers ignore it over plain http, so `next start` on localhost is unaffected.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  // Passkeys need WebAuthn in this site's own pages; nothing needs the camera, microphone, location or Payment Request.
  { key: "Permissions-Policy", value: "publickey-credentials-get=(self), publickey-credentials-create=(self), camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The repo-wide `pnpm lint` checks this app; skip Next's own lint pass.
  eslint: { ignoreDuringBuilds: true },
  env: {
    NEXT_PUBLIC_LOCAL_PHOTOS: localPhotos(),
    CSP_RELOAD_SCRIPT_HASH: RELOAD_SCRIPT_HASH,
  },
  async headers() {
    return [
      { source: "/(.*)", headers: SECURITY_HEADERS },
      // Every page but sign-in and the dashboard, whose policy (with a nonce) comes from src/middleware.ts.
      { source: "/", headers: [{ key: "Content-Security-Policy", value: PUBLIC_CSP }] },
      { source: "/:path((?!app(?:/|$)|sign-in(?:/|$)).+)", headers: [{ key: "Content-Security-Policy", value: PUBLIC_CSP }] },
    ];
  },
};

export default config;
