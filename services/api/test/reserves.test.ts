import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { decodeReceipt, decodeReserves, ChainUnavailable, type ChainOracleRate, type ChainReserves } from "../src/chain-receipts.js";
import { ApiError } from "../src/errors.js";
import { RateLimiter } from "../src/rate-limit.js";
import { registerReservesRoutes, type ReservesReader } from "../src/routes-reserves.js";

const CONTRACT = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";
const ANCHOR = "GDF6AAMXSE2SQTUMVHO7BWFPLXVEHTUJDNX6C3HE3LO5Y7UJ2YMBAS6U";

function app(reader: ReservesReader) {
  const server = Fastify();
  server.setErrorHandler((error, _req, reply) =>
    error instanceof ApiError ? reply.status(error.status).send({ code: error.code }) : reply.status(500).send({ code: "internal" }),
  );
  registerReservesRoutes(server, { reader, contractId: CONTRACT, limiter: new RateLimiter(), now: () => new Date("2026-12-21T12:00:00Z") });
  return server;
}

const reserves: ChainReserves = { anchor: ANCHOR, heldUsdc: 12_000_000_000n, owedUsdc: 7_000_000_000n, owedKobo: 9_681_429n, openReceipts: 2, covered: true };

describe("GET /v1/reserves", () => {
  it("shows what the anchor holds against what it owes, and the oracle rate, from the contract", async () => {
    const oracle: ChainOracleRate = { ok: true, rate: 13_927_576_601n, ngnTimestamp: 1_797_849_654, usdcTimestamp: 1_797_849_600 };
    const res = await app({ reserves: () => Promise.resolve(reserves), oracleRate: () => Promise.resolve(oracle) }).inject({ url: "/v1/reserves" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      contract_id: CONTRACT,
      anchor: ANCHOR,
      held_usdc: "1200.0000000",
      owed_usdc: "700.0000000",
      owed_ngn: "96814.29",
      open_receipts: 2,
      covered: true,
      oracle: { available: true, rate: "1392.7576601", ngn_price_at: "2026-12-21T10:40:54.000Z", usdc_price_at: "2026-12-21T10:40:00.000Z" },
      read_at: "2026-12-21T12:00:00.000Z",
      network: "stellar:testnet",
    });
  });

  it("still shows reserves when the oracle has no fresh price, and says why", async () => {
    const res = await app({ reserves: () => Promise.resolve(reserves), oracleRate: () => Promise.resolve({ ok: false, reason: "stale" }) }).inject({ url: "/v1/reserves" });
    expect(res.json()).toMatchObject({ covered: true, oracle: { available: false, reason: "stale" } });
  });

  it("answers 503 when the chain cannot be read", async () => {
    const down = () => Promise.reject(new ChainUnavailable("timeout"));
    const res = await app({ reserves: down, oracleRate: down }).inject({ url: "/v1/reserves" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ code: "chain_unavailable" });
  });
});

describe("decoding the contract's structs", () => {
  it("reads reserves exactly, and refuses a struct of the wrong shape", () => {
    expect(
      decodeReserves({ anchor: ANCHOR, held_usdc: 5n, owed_usdc: 7n, owed_kobo: 9n, open_receipts: 1, covered: false }),
    ).toEqual({ anchor: ANCHOR, heldUsdc: 5n, owedUsdc: 7n, owedKobo: 9n, openReceipts: 1, covered: false });
    expect(() => decodeReserves({ anchor: ANCHOR })).toThrow();
  });

  it("reads a receipt's oracle rate, with 0 (no naira leg) as none", () => {
    const base = {
      gross_usdc: 1n, usdc_leg: 0n, naira_leg_usdc: 1n, ngn_out: 1n, executed_rate: 1n, reference_rate: 1n,
      reference_date: 20261215, gap_bps: 0, fee_usdc: 0n, quote_id: "q", bank_ref: null, status: 0,
      bank_reference: null, refund_tx: null, ledger: 1,
    };
    expect(decodeReceipt({ ...base, oracle_rate: 13_927_576_601n }).oracleRate).toBe(13_927_576_601n);
    expect(decodeReceipt({ ...base, oracle_rate: 0n }).oracleRate).toBeNull();
    // Receipts from the registry before the rate guard have no such field.
    expect(decodeReceipt(base).oracleRate).toBeNull();
  });
});
