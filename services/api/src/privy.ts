// Privy sign-in for people who have never used crypto: email or Google, no
// seed phrase. The browser sends Privy's access token; we verify it here with
// Privy's public keys for our app. No Privy secret is needed for that.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export class PrivyTokenError extends Error {
  override readonly name = "PrivyTokenError";
}

export interface PrivyVerifierOptions {
  /** Payline's own Privy app id (never CarePurse's). */
  readonly appId: string;
  /** Signing keys; defaults to Privy's published JWKS for the app. Tests pass local keys. */
  readonly keys?: JWTVerifyGetKey;
}

export const PRIVY_ISSUER = "privy.io";
const PRIVY_USER = /^did:privy:[A-Za-z0-9]{1,64}$/;

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** The verified email in an identity token's linked_accounts (a JSON string or an array). */
export function emailOf(linked: unknown): string | null {
  let accounts: unknown = linked;
  if (typeof linked === "string") {
    try {
      accounts = JSON.parse(linked);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(accounts)) return null;
  const pick = (type: string, field: string) => {
    for (const a of accounts as Record<string, unknown>[]) {
      const value = a?.["type"] === type ? a[field] : undefined;
      if (typeof value === "string" && EMAIL.test(value) && value.length <= 254) return value.toLowerCase();
    }
    return null;
  };
  return pick("email", "address") ?? pick("google_oauth", "email");
}

export class PrivyVerifier {
  readonly #appId: string;
  readonly #keys: JWTVerifyGetKey;

  constructor(options: PrivyVerifierOptions) {
    if (!/^[A-Za-z0-9]{8,64}$/.test(options.appId)) throw new Error("PRIVY_APP_ID does not look like a Privy app id");
    this.#appId = options.appId;
    this.#keys =
      options.keys ??
      createRemoteJWKSet(new URL(`https://auth.privy.io/api/v1/apps/${options.appId}/jwks.json`), {
        timeoutDuration: 5000,
        cooldownDuration: 30_000,
      });
  }

  /**
   * Reads a Privy identity token: the user id and the email Privy verified
   * (an email login, else a Google login's email). Needs "identity tokens"
   * turned on for the app in Privy's dashboard.
   */
  async verifyIdentity(token: string): Promise<{ subject: string; email: string | null }> {
    let payload: Record<string, unknown>;
    try {
      ({ payload } = await jwtVerify(token, this.#keys, { issuer: PRIVY_ISSUER, audience: this.#appId, algorithms: ["ES256"], clockTolerance: 5 }));
    } catch {
      throw new PrivyTokenError("invalid or expired Privy identity token");
    }
    const sub = payload["sub"];
    if (typeof sub !== "string" || !PRIVY_USER.test(sub)) throw new PrivyTokenError("Privy identity token has no user");
    return { subject: sub, email: emailOf(payload["linked_accounts"]) };
  }

  /** Returns the Privy user id (did:privy:...) for a valid access token, or throws PrivyTokenError. */
  async verify(token: string): Promise<string> {
    let sub: unknown;
    try {
      ({ payload: { sub } } = await jwtVerify(token, this.#keys, {
        issuer: PRIVY_ISSUER,
        audience: this.#appId,
        algorithms: ["ES256"],
        clockTolerance: 5,
      }));
    } catch {
      throw new PrivyTokenError("invalid or expired Privy token");
    }
    if (typeof sub !== "string" || !PRIVY_USER.test(sub)) throw new PrivyTokenError("Privy token has no user");
    return sub;
  }
}
