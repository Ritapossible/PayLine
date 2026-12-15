import { Horizon, Networks } from "@stellar/stellar-sdk";
import { HORIZON_URL, Sep10, type ClaimChallenge } from "@payline/stellar";
import type { FastifyInstance } from "fastify";
import { Authenticator } from "./auth.js";
import type { ApiConfig } from "./config.js";
import { createDb, type Db } from "./db.js";
import { PrivyVerifier } from "./privy.js";
import { buildServer } from "./server.js";

/** Single-use SEP-10 challenges, kept in `sep10_challenges`. Old rows are pruned as new ones arrive. */
export function claimChallenge(db: Db): ClaimChallenge {
  return async ({ txHash, account, expiresAt }) => {
    const used = await db.query("insert into sep10_challenges (tx_hash, account, expires_at) values ($1, $2, $3) on conflict do nothing", [
      txHash,
      account,
      expiresAt,
    ]);
    await db.query("delete from sep10_challenges where expires_at < now() - interval '1 hour'");
    return used.rowCount === 1;
  };
}

export interface Runtime {
  readonly db: Db;
  http(logger: boolean): FastifyInstance;
}

export function createRuntime(config: ApiConfig): Runtime {
  const db = createDb(config.databaseUrl);
  const sep10 = new Sep10({
    claim: claimChallenge(db),
    horizon: new Horizon.Server(HORIZON_URL),
    signingKey: config.sep10SigningKey,
    jwtSecret: config.sessionSecret,
    homeDomain: config.homeDomain,
    webAuthDomain: config.homeDomain,
    issuer: `${config.baseUrl}/v1/auth/stellar`,
    networkPassphrase: Networks.TESTNET,
  });
  const privy = config.privyAppId ? new PrivyVerifier({ appId: config.privyAppId }) : undefined;
  const auth = new Authenticator(privy ? { db, sep10, privy } : { db, sep10 });
  return {
    db,
    http: (logger) =>
      buildServer({
        db,
        auth,
        sep10,
        signingKey: config.sep10SigningKey.publicKey(),
        networkPassphrase: Networks.TESTNET,
        baseUrl: config.baseUrl,
        corsOrigins: config.corsOrigins,
        logger,
      }),
  };
}
