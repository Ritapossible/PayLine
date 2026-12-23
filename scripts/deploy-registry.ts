/**
 * Builds nothing: run `stellar contract build` in contracts/ first.
 * Deploys a fresh `payline_registry` to testnet with the accounts from
 * `pnpm setup:testnet`, then saves its id to `.env` and `deploy/testnet.json`.
 *
 * Every naira rate the registry records is checked against two SEP-40 feeds
 * (docs/ORACLE.md):
 * - USDC in US dollars: Reflector's testnet CEX feed.
 * - The naira in US dollars: Payline's own feed (`payline_rate_feed`),
 *   deployed here unless RATE_FEED_CONTRACT_ID is already set, and published
 *   by RATE_FEED_SECRET from CoinGecko's market price. No public Stellar
 *   oracle carries NGN on testnet.
 *
 * Roles: the admin is the operator, which can only set the bank-proof gate.
 * It is REGISTRY_ADMIN_SECRET when set (the hosted demo, PAYLINE_ENV=hosted),
 * so the demo business's key on the server can't do that; in development the
 * treasury is also the admin. Any account can be an employer: each one
 * invites its own payees and pays them from its own balance. The treasury is
 * the demo business, recorded under roles.treasury.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  FEED_DECIMALS,
  REFLECTOR_TESTNET_CEX,
  ROOT,
  deployWasm,
  fetchAgreedNairaPrice,
  mergeDeploy,
  oracleAsset,
  publishNairaPrice,
  rateGuard,
  read,
  type RateGuard,
  ENV_FILE,
  paylineEnv,
} from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const WASM_DIR = resolve(ROOT, "contracts/target/wasm32v1-none/release");
const FEE_BPS = 50; // 0.5%, shown on every receipt as its own line
/**
 * The naira feed is published every 30 minutes (RATE_FEED_INTERVAL_MS on the feed service). Each publish
 * pays testnet storage rent, which was over 100 XLM a time in December 2026, and the naira's
 * market price moves slowly, so every 10 minutes cost more than it bought.
 */
const FEED_RESOLUTION = 1_800;
/** A band in bps from the environment, or the default; the contract refuses more than 2,000. */
function bandBps(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 2_000) throw new Error(`${name} must be a whole number of bps from 1 to 2000`);
  return value;
}
const GUARD_LIMITS = {
  /**
   * The CBN reference rate may differ from the market by 5% either way (GUARD_MAX_REFERENCE_DRIFT_BPS).
   * The CBN's official rate and CoinGecko's market naira price are often more than 2% apart, so a
   * tighter band would refuse ordinary days' payroll.
   */
  maxReferenceDriftBps: bandBps("GUARD_MAX_REFERENCE_DRIFT_BPS", 500),
  /**
   * A quote's executed rate (the anchor's 1% spread included) may differ from the market by 7% either way
   * (GUARD_MAX_EXECUTED_GAP_BPS). Keep it at least the reference drift plus the anchor's spread.
   */
  maxExecutedGapBps: bandBps("GUARD_MAX_EXECUTED_GAP_BPS", 700),
  /** Two hours: three missed naira prices (published every 30 minutes). */
  ngnMaxAge: 7_200,
  /** Thirty minutes: six missed Reflector rounds. */
  usdcMaxAge: 1_800,
};

const address = (a: string) => Address.fromString(a).toScVal();

async function deployFeed(deployer: Keypair, publisher: string): Promise<{ contractId: string; wasmHash: string; deployTx: string }> {
  const wasm = readFileSync(resolve(WASM_DIR, "payline_rate_feed.wasm"));
  return deployWasm(deployer, wasm, [
    address(publisher),
    oracleAsset("USD"),
    xdr.ScVal.scvVec([oracleAsset("NGN")]),
    nativeToScVal(FEED_DECIMALS, { type: "u32" }),
    nativeToScVal(FEED_RESOLUTION, { type: "u32" }),
  ]);
}

async function main(): Promise<void> {
  const env = new EnvFile(ENV_FILE);
  const publicKey = (name: string) => Keypair.fromSecret(env.require(name)).publicKey();
  const treasury = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const adminSecret = env.get("REGISTRY_ADMIN_SECRET");
  const admin = adminSecret === undefined ? treasury : Keypair.fromSecret(adminSecret);
  if (paylineEnv() !== null && admin === treasury) throw new Error(`REGISTRY_ADMIN_SECRET is not set in ${ENV_FILE}; run pnpm setup:testnet with the same PAYLINE_ENV first`);
  const publisher = Keypair.fromSecret(env.require("RATE_FEED_SECRET"));
  const roles = {
    admin: admin.publicKey(),
    treasury: treasury.publicKey(),
    token: env.require("USDC_CONTRACT_ID"),
    anchor: publicKey("ANCHOR_SECRET"),
    settler: publicKey("SETTLER_SECRET"),
    feeTo: publicKey("FEES_SECRET"),
  };

  let feedId = env.get("RATE_FEED_CONTRACT_ID");
  if (feedId === undefined) {
    const feed = await deployFeed(treasury, publisher.publicKey());
    feedId = feed.contractId;
    env.set("RATE_FEED_CONTRACT_ID", feedId);
    mergeDeploy({
      rateFeed: {
        contractId: feedId,
        wasmHash: feed.wasmHash,
        deployTx: feed.deployTx,
        deployedAt: new Date().toISOString(),
        publisher: publisher.publicKey(),
        base: "USD",
        asset: "NGN",
        decimals: FEED_DECIMALS,
        resolution: FEED_RESOLUTION,
        source: "average of CoinGecko and Coinbase USDC in NGN and USD, published only when they agree",
      },
    });
    console.log(`payline_rate_feed ${feedId}`);
  }

  // The registry refuses naira legs until both feeds have a fresh price.
  // CoinGecko refreshes every few minutes; the feed only takes newer prices.
  const price = await fetchAgreedNairaPrice();
  const published = BigInt((await read(treasury.publicKey(), feedId, "last_timestamp")) as bigint | number);
  if (BigInt(price.observedAt) > published) {
    const publishTx = await publishNairaPrice(publisher, feedId, price, Math.floor(Date.now() / 1000));
    console.log(`naira price ${price.nairaPerUsd} (7 decimals) published in ${publishTx}`);
  } else {
    console.log(`naira feed already holds the latest price (observed at ${published})`);
  }

  const guard: RateGuard = {
    ngn: { contract: feedId, asset: "NGN", maxAge: GUARD_LIMITS.ngnMaxAge },
    usdc: { contract: REFLECTOR_TESTNET_CEX, asset: "USDC", maxAge: GUARD_LIMITS.usdcMaxAge },
    maxReferenceDriftBps: GUARD_LIMITS.maxReferenceDriftBps,
    maxExecutedGapBps: GUARD_LIMITS.maxExecutedGapBps,
  };
  const wasm = readFileSync(resolve(WASM_DIR, "payline_registry.wasm"));
  const { contractId, wasmHash, deployTx } = await deployWasm(treasury, wasm, [
    address(roles.admin),
    address(roles.token),
    address(roles.anchor),
    address(roles.settler),
    address(roles.feeTo),
    nativeToScVal(FEE_BPS, { type: "u32" }),
    rateGuard(guard),
  ]);

  const oracle = (await read(treasury.publicKey(), contractId, "oracle_rate")) as { rate: bigint };
  env.set("PAYLINE_CONTRACT_ID", contractId);
  mergeDeploy({
    registry: {
      contractId,
      wasmHash,
      deployTx,
      deployedAt: new Date().toISOString(),
      feeBps: FEE_BPS,
      roles,
      rateGuard: { ...guard, firstOracleRate: oracle.rate.toString() },
    },
  });
  console.log(`payline_registry ${contractId}`);
  console.log(`deploy tx ${deployTx}`);
  console.log(`oracle rate ${oracle.rate} naira per USDC (7 decimals)`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
