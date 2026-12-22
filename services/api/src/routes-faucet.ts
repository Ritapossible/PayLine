// The in-app test USDC faucet for passkey wallets (faucet.ts). Signed-in only;
// it pays the caller's own passkey wallet a fixed amount, and nothing else.
import type { FastifyInstance } from "fastify";
import { USDC_DECIMALS, formatUnits } from "@payline/shared";
import type { Authenticator } from "./auth.js";
import type { FaucetService } from "./faucet.js";
import type { RateLimiter } from "./rate-limit.js";

export interface FaucetRoutesOptions {
  readonly auth: Authenticator;
  readonly faucet: FaucetService;
  readonly limiter: RateLimiter;
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);

export function registerFaucetRoutes(app: FastifyInstance, o: FaucetRoutesOptions): void {
  app.get("/v1/me/faucet", async (request) => {
    const session = await o.auth.session(request.headers.authorization);
    await o.limiter.hit("read_balances", session.userId);
    const s = await o.faucet.status(session);
    return {
      wallet: s.wallet,
      amount_usdc: usdc(s.perClaim),
      next_claim_at: s.nextClaimAt?.toISOString() ?? null,
      available: s.available,
    };
  });

  app.post("/v1/me/faucet", async (request, reply) => {
    const session = await o.auth.session(request.headers.authorization);
    await o.limiter.hit("faucet", session.userId);
    await o.limiter.hitIp("faucet", request.ip);
    const c = await o.faucet.claim(session);
    return reply.status(201).send({
      wallet: c.wallet,
      amount_usdc: usdc(c.amount),
      tx_hash: c.txHash,
      tx_url: `https://stellar.expert/explorer/testnet/tx/${c.txHash}`,
      next_claim_at: c.nextClaimAt.toISOString(),
    });
  });
}
