import type { WalletKind } from "./wallet";

/**
 * The dashboard session kept in sessionStorage. Stellar sessions carry the
 * API's own token, which expires; email and Google sessions keep no token at
 * all, because Privy hands out a fresh one for every call.
 */
export type Stored =
  | { mode: "sample" }
  | { mode: "live"; via: "stellar"; token: string; account: string; expiresAt: number; wallet: WalletKind }
  | { mode: "live"; via: "privy"; account: string | null; wallet?: WalletKind };

/** Where the dashboard session lives in sessionStorage. */
export const SESSION_KEY = "payline.session";

/**
 * Opens sample mode without the session provider, for pages outside the
 * dashboard (such as /demo) that link straight into it. The dashboard reads
 * it on load.
 */
export function startSampleSession(): void {
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ mode: "sample" } satisfies Stored));
  } catch {
    // Storage blocked: the dashboard sends the person to sign-in, which offers sample mode too.
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Reads a stored session, or null when it is missing, malformed, expired or no longer allowed. */
export function parseStored(raw: string | null, now: number, privyConfigured: boolean): Stored | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  if (value["mode"] === "sample") return { mode: "sample" };
  if (value["mode"] !== "live") return null;

  const account = value["account"];
  if (value["via"] === "privy") {
    if (!privyConfigured) return null;
    return {
      mode: "live",
      via: "privy",
      account: typeof account === "string" ? account : null,
      ...(value["wallet"] === "albedo" || value["wallet"] === "freighter" ? { wallet: value["wallet"] } : {}),
    };
  }
  // Sessions saved before email sign-in existed have no "via": they are wallet sessions.
  if (value["via"] !== undefined && value["via"] !== "stellar") return null;
  const token = value["token"];
  const expiresAt = value["expiresAt"];
  if (typeof token !== "string" || typeof account !== "string" || typeof expiresAt !== "number") return null;
  if (expiresAt < now) return null;
  // Sessions saved before Albedo existed signed with Freighter.
  const wallet: WalletKind = value["wallet"] === "albedo" ? "albedo" : "freighter";
  return { mode: "live", via: "stellar", token, account, expiresAt, wallet };
}
