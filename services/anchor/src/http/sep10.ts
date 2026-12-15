import { createHash } from "node:crypto";
import { Horizon, Keypair, NotFoundError, StrKey, WebAuth } from "@stellar/stellar-sdk";
import { SignJWT, jwtVerify } from "jose";
import type { Db } from "../db/index.js";

/** How long a signed challenge may take to come back, and how long the token lasts. */
const CHALLENGE_SECONDS = 300;
const TOKEN_SECONDS = 3600;

export class AuthError extends Error {
  override readonly name = "AuthError";
}

export interface Sep10Options {
  readonly db: Db;
  readonly horizon: Horizon.Server;
  readonly signingKey: Keypair;
  readonly jwtSecret: string;
  readonly homeDomain: string;
  readonly webAuthDomain: string;
  /** The token's issuer: this server's auth endpoint URL. */
  readonly issuer: string;
  readonly networkPassphrase: string;
}

/**
 * SEP-10 Stellar Web Authentication. The client proves control of a Stellar
 * account by signing a challenge transaction (never submitted) and receives a
 * short-lived JWT for that account.
 */
export class Sep10 {
  readonly #o: Sep10Options;
  readonly #key: Uint8Array;

  constructor(options: Sep10Options) {
    if (Buffer.byteLength(options.jwtSecret) < 32) throw new Error("SEP-10 JWT secret must be at least 32 bytes");
    this.#o = options;
    this.#key = new TextEncoder().encode(options.jwtSecret);
  }

  challenge(account: string): string {
    if (!StrKey.isValidEd25519PublicKey(account)) throw new AuthError("account must be a G... Stellar address");
    return WebAuth.buildChallengeTx(
      this.#o.signingKey,
      account,
      this.#o.homeDomain,
      CHALLENGE_SECONDS,
      this.#o.networkPassphrase,
      this.#o.webAuthDomain,
    );
  }

  /**
   * Verifies a signed challenge and issues a token. If the account exists, its
   * signers must meet the medium threshold; if it does not exist yet, the
   * master key must have signed. Each challenge buys exactly one token.
   */
  async token(challengeXdr: string): Promise<string> {
    const { homeDomain, webAuthDomain, networkPassphrase, signingKey } = this.#o;
    let account: string;
    let hash: string;
    let maxTime: number;
    try {
      const read = WebAuth.readChallengeTx(challengeXdr, signingKey.publicKey(), networkPassphrase, homeDomain, webAuthDomain);
      account = read.clientAccountID;
      hash = Buffer.from(read.tx.hash()).toString("hex");
      maxTime = Number(read.tx.timeBounds?.maxTime ?? 0);
      const onChain = await this.#loadAccount(account);
      if (onChain) {
        WebAuth.verifyChallengeTxThreshold(
          challengeXdr,
          signingKey.publicKey(),
          networkPassphrase,
          onChain.thresholds.med_threshold,
          onChain.signers,
          homeDomain,
          webAuthDomain,
        );
      } else {
        WebAuth.verifyChallengeTxSigners(challengeXdr, signingKey.publicKey(), networkPassphrase, [account], homeDomain, webAuthDomain);
      }
    } catch (error) {
      if (error instanceof WebAuth.InvalidChallengeError) throw new AuthError(error.message);
      throw error;
    }

    const used = await this.#o.db.query(
      "insert into sep10_challenges (tx_hash, account, expires_at) values ($1, $2, to_timestamp($3)) on conflict do nothing",
      [hash, account, maxTime],
    );
    if (used.rowCount === 0) throw new AuthError("this challenge has already been used");
    await this.#o.db.query("delete from sep10_challenges where expires_at < now() - interval '1 hour'");

    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(this.#o.issuer)
      .setSubject(account)
      .setIssuedAt(now)
      .setExpirationTime(now + TOKEN_SECONDS)
      .setJti(createHash("sha256").update(hash).digest("hex").slice(0, 32))
      .sign(this.#key);
  }

  /** Returns the authenticated account for a bearer token, or throws AuthError. */
  async verify(authorization: string | undefined): Promise<string> {
    const match = /^Bearer\s+(.+)$/i.exec(authorization ?? "");
    if (!match?.[1]) throw new AuthError("missing bearer token");
    try {
      const { payload } = await jwtVerify(match[1], this.#key, { issuer: this.#o.issuer, algorithms: ["HS256"] });
      if (typeof payload.sub !== "string" || !StrKey.isValidEd25519PublicKey(payload.sub)) throw new AuthError("token has no account");
      return payload.sub;
    } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new AuthError("invalid or expired token");
    }
  }

  async #loadAccount(account: string): Promise<Horizon.AccountResponse | null> {
    try {
      return await this.#o.horizon.loadAccount(account);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }
}
