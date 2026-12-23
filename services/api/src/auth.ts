import { decodeJwt } from "jose";
import { Sep10Error, type Sep10 } from "@payline/stellar";
import { signIn, type Identity, type Session } from "./accounts.js";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";
import { authenticateKey, looksLikeKey, type KeyPrincipal } from "./keys.js";
import { PRIVY_ISSUER, PrivyTokenError, type PrivyVerifier } from "./privy.js";
import { Sessions, tokenSession } from "./sessions.js";

/** A dashboard user (Privy or Stellar sign-in) or a server using an API key. */
export type Principal = ({ readonly kind: "user" } & Session) | ({ readonly kind: "key" } & KeyPrincipal);

export interface AuthenticatorOptions {
  readonly db: Db;
  readonly sep10: Sep10;
  /** Absent when PRIVY_APP_ID is not set: email and Google sign-in are then off. */
  readonly privy?: PrivyVerifier;
}

function bearer(authorization: string | undefined): string {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!match?.[1]) throw new ApiError("unauthorized", "send Authorization: Bearer <API key or sign-in token>");
  return match[1];
}

export class Authenticator {
  readonly #o: AuthenticatorOptions;
  readonly #sessions: Sessions;

  constructor(options: AuthenticatorOptions) {
    this.#o = options;
    this.#sessions = new Sessions(options.db);
  }

  get privyEnabled(): boolean {
    return this.#o.privy !== undefined;
  }

  /**
   * Proves a sign-in token and returns the identity. The token's issuer only
   * chooses which check runs; the check itself is a full signature verification.
   */
  async identity(token: string): Promise<Identity> {
    let issuer: unknown;
    try {
      issuer = decodeJwt(token).iss;
    } catch {
      throw new ApiError("unauthorized", "invalid sign-in token");
    }
    if (issuer === PRIVY_ISSUER) {
      const { privy } = this.#o;
      if (!privy) throw new ApiError("sign_in_unavailable", "email and Google sign-in are not set up on this server");
      try {
        return { provider: "privy", subject: await privy.verify(token) };
      } catch (error) {
        if (error instanceof PrivyTokenError) throw new ApiError("unauthorized", error.message);
        throw error;
      }
    }
    try {
      return { provider: "stellar", subject: await this.#o.sep10.verifyToken(token) };
    } catch (error) {
      if (error instanceof Sep10Error) throw new ApiError("unauthorized", error.message);
      throw error;
    }
  }

  /** The Privy user and the email Privy verified, from a Privy identity token. */
  async privyEmail(token: string): Promise<{ subject: string; email: string | null }> {
    const { privy } = this.#o;
    if (!privy) throw new ApiError("sign_in_unavailable", "email and Google sign-in are not set up on this server");
    try {
      return await privy.verifyIdentity(token);
    } catch (error) {
      if (error instanceof PrivyTokenError) throw new ApiError("unauthorized", error.message);
      throw error;
    }
  }

  /** Any caller: an API key or a signed-in user. */
  async principal(authorization: string | undefined): Promise<Principal> {
    const token = bearer(authorization);
    if (looksLikeKey(token)) return { kind: "key", ...(await authenticateKey(this.#o.db, token)) };
    const identity = await this.identity(token);
    const user = await signIn(this.#o.db, identity);
    // A valid signature is not enough: the session must not have been signed out.
    await this.#sessions.check(user.userId, tokenSession(token, identity));
    return { kind: "user", ...user };
  }

  /** Ends the session this token belongs to, on the server: the token stops working at once. */
  async signOut(authorization: string | undefined): Promise<void> {
    const token = bearer(authorization);
    if (looksLikeKey(token)) throw new ApiError("forbidden", "an API key is revoked from the dashboard, not signed out");
    const identity = await this.identity(token);
    const user = await signIn(this.#o.db, identity);
    // Signing out twice is fine; check() would refuse a session that has already ended.
    await this.#sessions.signOut(user.userId, tokenSession(token, identity));
  }

  /** Ends every session of the signed-in person, this one included. */
  async signOutEverywhere(authorization: string | undefined): Promise<void> {
    const session = await this.session(authorization);
    await this.#sessions.signOutEverywhere(session.userId);
  }

  /** Dashboard-only routes (keys, webhooks, account): a signed-in person, never an API key. */
  async session(authorization: string | undefined): Promise<Session> {
    const principal = await this.principal(authorization);
    if (principal.kind !== "user") throw new ApiError("forbidden", "this needs a signed-in person, not an API key");
    return { userId: principal.userId, organizationId: principal.organizationId, via: principal.via };
  }
}
