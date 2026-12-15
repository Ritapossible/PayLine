/**
 * Builds nothing: run `stellar contract build` in contracts/ first.
 * Deploys a fresh `payline_registry` to testnet with the accounts from
 * `pnpm setup:testnet`, then saves its id to `.env` and `deploy/testnet.json`.
 *
 * Testnet roles: the treasury account is both admin and treasury for the
 * demo employer. Real employers use their own passkey smart account.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Address, Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { ROOT, mergeDeploy } from "./lib/deploy-file.js";
import { EnvFile } from "./lib/env-file.js";
import { deployWasm } from "./lib/soroban.js";

const WASM = resolve(ROOT, "contracts/target/wasm32v1-none/release/payline_registry.wasm");
const FEE_BPS = 50; // 0.5%, shown on every receipt as its own line

async function main(): Promise<void> {
  const env = new EnvFile(resolve(ROOT, ".env"));
  const publicKey = (name: string) => Keypair.fromSecret(env.require(name)).publicKey();
  const treasury = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const roles = {
    admin: treasury.publicKey(),
    treasury: treasury.publicKey(),
    token: env.require("USDC_CONTRACT_ID"),
    anchor: publicKey("ANCHOR_SECRET"),
    settler: publicKey("SETTLER_SECRET"),
    feeTo: publicKey("FEES_SECRET"),
  };
  const address = (a: string) => Address.fromString(a).toScVal();

  const { contractId, wasmHash, deployTx } = await deployWasm(treasury, readFileSync(WASM), [
    address(roles.admin),
    address(roles.treasury),
    address(roles.token),
    address(roles.anchor),
    address(roles.settler),
    address(roles.feeTo),
    nativeToScVal(FEE_BPS, { type: "u32" }),
  ]);

  env.set("PAYLINE_CONTRACT_ID", contractId);
  mergeDeploy({
    registry: { contractId, wasmHash, deployTx, deployedAt: new Date().toISOString(), feeBps: FEE_BPS, roles },
  });
  console.log(`payline_registry ${contractId}`);
  console.log(`deploy tx ${deployTx}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
