import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Horizon, Keypair, Networks, NotFoundError, TransactionBuilder } from "@stellar/stellar-sdk";
import { Sep10 } from "@payline/stellar";
import type { FastifyInstance } from "fastify";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { expect } from "vitest";
import { Authenticator } from "../src/auth.js";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, SCHEMA, type Db } from "../src/db.js";
import { PrivyVerifier } from "../src/privy.js";
import { claimChallenge } from "../src/runtime.js";
import { buildServer } from "../src/server.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
export const url = process.env["TEST_DATABASE_URL"];

export const BASE = "http://api.test";
export const PRIVY_APP = "clpaylinetestapp0001";
export const DASHBOARD = "https://app.payline.test";

/** Accounts in these tests do not exist on-chain, so SEP-10 checks the master key. */
const horizon = { loadAccount: () => Promise.reject(new NotFoundError("not found", {})) } as unknown as Horizon.Server;

export interface Harness {
  readonly db: Db;
  readonly app: FastifyInstance;
  /** Mints a Privy-style access token signed by the test key. */
  privyToken(user: string, overrides?: { audience?: string; issuer?: string; expiresIn?: string; key?: CryptoKey }): Promise<string>;
  stellarToken(who: Keypair): Promise<string>;
  close(): Promise<void>;
}

export async function harness(options: { privy?: boolean } = {}): Promise<Harness> {
  const db = createDb(url ?? "");
  await db.query(`drop schema if exists ${SCHEMA} cascade`);
  await migrate(db);

  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "ES256" };
  const signingKey = Keypair.random();
  const sep10 = new Sep10({
    claim: claimChallenge(db),
    horizon,
    signingKey,
    jwtSecret: "s".repeat(32),
    homeDomain: "api.test",
    webAuthDomain: "api.test",
    issuer: `${BASE}/v1/auth/stellar`,
    networkPassphrase: Networks.TESTNET,
  });
  const privy = options.privy === false ? undefined : new PrivyVerifier({ appId: PRIVY_APP, keys: createLocalJWKSet({ keys: [jwk] }) });
  const auth = new Authenticator(privy ? { db, sep10, privy } : { db, sep10 });
  const app = buildServer({
    db,
    auth,
    sep10,
    signingKey: signingKey.publicKey(),
    networkPassphrase: Networks.TESTNET,
    baseUrl: BASE,
    corsOrigins: [DASHBOARD],
  });

  return {
    db,
    app,
    privyToken: (user, o = {}) =>
      new SignJWT({ sid: "session-1" })
        .setProtectedHeader({ alg: "ES256", kid: "test", typ: "JWT" })
        .setIssuer(o.issuer ?? "privy.io")
        .setAudience(o.audience ?? PRIVY_APP)
        .setSubject(user)
        .setIssuedAt()
        .setExpirationTime(o.expiresIn ?? "1h")
        .sign(o.key ?? privateKey),
    async stellarToken(who) {
      const challenge = await app.inject({ method: "GET", url: `/v1/auth/stellar?account=${who.publicKey()}` });
      expect(challenge.statusCode).toBe(200);
      const tx = TransactionBuilder.fromXDR(challenge.json<{ transaction: string }>().transaction, Networks.TESTNET);
      tx.sign(who);
      const res = await app.inject({ method: "POST", url: "/v1/auth/stellar", payload: { transaction: tx.toXDR() } });
      expect(res.statusCode).toBe(200);
      return res.json<{ token: string }>().token;
    },
    async close() {
      await app.close();
      await db.end();
    },
  };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export async function truncate(db: Db): Promise<void> {
  await db.query("truncate api_keys, identities, memberships, organizations, users, sep10_challenges cascade");
}
