// Proof of reserves, read live from the contract: the anchor's USDC against
// what it owes on naira legs the bank has not confirmed, and the oracle rate
// every naira rate is checked against (docs/ORACLE.md). No key: anyone can
// read it, and anyone can repeat the same two contract reads themselves.
import type { FastifyInstance } from "fastify";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits } from "@payline/shared";
import { ChainUnavailable, type ChainOracleRate, type ChainReserves } from "./chain-receipts.js";
import { ApiError } from "./errors.js";
import type { RateLimiter } from "./rate-limit.js";

export interface ReservesReader {
  reserves(): Promise<ChainReserves>;
  oracleRate(): Promise<ChainOracleRate>;
}

export interface ReservesRoutesOptions {
  readonly reader: ReservesReader;
  readonly contractId: string;
  readonly limiter: RateLimiter;
  readonly now?: () => Date;
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

export function registerReservesRoutes(app: FastifyInstance, o: ReservesRoutesOptions): void {
  app.get("/v1/reserves", async (request) => {
    await o.limiter.hitIp("read", request.ip);
    let reserves: ChainReserves;
    let oracle: ChainOracleRate;
    try {
      [reserves, oracle] = await Promise.all([o.reader.reserves(), o.reader.oracleRate()]);
    } catch (error) {
      if (error instanceof ChainUnavailable) throw new ApiError("chain_unavailable", "Stellar testnet RPC is unavailable; try again");
      throw error;
    }
    return {
      contract_id: o.contractId,
      anchor: reserves.anchor,
      held_usdc: usdc(reserves.heldUsdc),
      owed_usdc: usdc(reserves.owedUsdc),
      owed_ngn: ngn(reserves.owedKobo),
      open_receipts: reserves.openReceipts,
      covered: reserves.covered,
      oracle: oracle.ok
        ? { available: true, rate: formatUnits(oracle.rate, 7, 7), ngn_price_at: at(oracle.ngnTimestamp), usdc_price_at: at(oracle.usdcTimestamp) }
        : { available: false, reason: oracle.reason },
      read_at: (o.now?.() ?? new Date()).toISOString(),
      network: "stellar:testnet",
    };
  });
}
