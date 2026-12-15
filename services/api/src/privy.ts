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
