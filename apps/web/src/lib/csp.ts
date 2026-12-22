/**
 * The site's Content-Security-Policy. Built in one place so the middleware
 * (sign-in and dashboard, with a per-request nonce) and next.config.ts (every
 * other page, prerendered, so no nonce) agree on everything but scripts.
 *
 * Sign-in and the dashboard hold the session, so their scripts must carry the
 * request's nonce or match the reload script's hash ('strict-dynamic' lets
 * those scripts load Next's chunks and Privy's). Prerendered pages can't get
 * a nonce, and Next inlines its page data in <script> tags, so they allow
 * inline scripts from this site only; they hold no session.
 */
export interface CspOptions {
  /** The PayLine API's origin, for connect-src. */
  apiOrigin: string | null;
  /** Email and Google sign-in through Privy: its frames, sockets and captcha. */
  privy: boolean;
  /** sha256 of the inline reload-to-top script, base64. */
  reloadScriptHash: string;
  /** A per-request nonce; omitted on prerendered pages. */
  nonce?: string;
  dev?: boolean;
}

const PRIVY_FRAMES = ["https://auth.privy.io", "https://verify.walletconnect.com", "https://verify.walletconnect.org"];
const PRIVY_CONNECT = [
  "https://auth.privy.io",
  "wss://relay.walletconnect.com",
  "wss://relay.walletconnect.org",
  "wss://www.walletlink.org",
  "https://*.rpc.privy.systems",
  "https://explorer-api.walletconnect.com",
];
const TURNSTILE = "https://challenges.cloudflare.com";
/** Stellar testnet's Horizon: a Freighter account pays a payout's deposit address from the browser. */
const TESTNET_HORIZON = "https://horizon-testnet.stellar.org";

export function buildCsp(o: CspOptions): string {
  const scripts = o.nonce ? [`'nonce-${o.nonce}'`, `'sha256-${o.reloadScriptHash}'`, "'strict-dynamic'", "'self'"] : ["'self'", "'unsafe-inline'"];
  if (o.privy) scripts.push(TURNSTILE);
  // React's development build evaluates code; production never does.
  if (o.dev) scripts.push("'unsafe-eval'");
  const connect = ["'self'", ...(o.apiOrigin ? [o.apiOrigin] : []), TESTNET_HORIZON, ...(o.privy ? PRIVY_CONNECT : []), ...(o.dev ? ["ws:"] : [])];
  const frames = o.privy ? [...PRIVY_FRAMES, TURNSTILE] : ["'none'"];
  const directives: [string, string[]][] = [
    ["default-src", ["'self'"]],
    ["script-src", scripts],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:", "blob:", "https://images.unsplash.com"]],
    ["font-src", ["'self'", "data:"]],
    ["connect-src", connect],
    ["frame-src", frames],
    ["child-src", o.privy ? PRIVY_FRAMES : ["'none'"]],
    ["worker-src", ["'self'", "blob:"]],
    ["manifest-src", ["'self'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
  ];
  // No upgrade-insecure-requests: HSTS covers the hosted site, and it would break `next start` on http://localhost.
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

/** The origin of an http(s) URL, or null. */
export function originOf(url: string | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}
