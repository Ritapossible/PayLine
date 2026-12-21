/**
 * Builds nothing: run `stellar contract build --package payline-bank-proof`
 * in contracts/ first. Deploys `payline_bank_proof` to testnet, bound to the
 * registry in PAYLINE_CONTRACT_ID, and saves its id to `.env`
 * (BANK_PROOF_CONTRACT_ID) and `deploy/testnet.json`. See docs/BANK_PROOF.md.
 *
 * The contract is immutable: it has no admin. A new attestor key or a change
 * to Reclaim's claim format means deploying a new one.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Address, Keypair } from "@stellar/stellar-sdk";
import { NOMBA_TRANSFER_ENDPOINT } from "@payline/bank-rail";
import { ROOT, bankProofConstructorArgs, deployWasm, mergeDeploy, read } from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const WASM = resolve(ROOT, "contracts/target/wasm32v1-none/release/payline_bank_proof.wasm");
/**
 * Reclaim's attestor (wss://attestor.reclaimprotocol.org/ws), the key that
 * signs zkFetch claims in Builder mode without a TEE. Seen on every proof
 * Payline has made; check a fresh proof's signer before deploying again.
 */
const RECLAIM_ATTESTORS = ["0x244897572368eadf65bfbc5aec98d8e5443a9072"];

async function main(): Promise<void> {
  const env = new EnvFile(resolve(ROOT, ".env"));
  const deployer = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const registry = env.require("PAYLINE_CONTRACT_ID");

  const { contractId, wasmHash, deployTx } = await deployWasm(
    deployer,
    readFileSync(WASM),
    bankProofConstructorArgs(Address.fromString(registry).toScVal(), RECLAIM_ATTESTORS, NOMBA_TRANSFER_ENDPOINT),
  );
  const config = (await read(deployer.publicKey(), contractId, "config")) as { registry: string; endpoint: string };
  if (config.registry !== registry || config.endpoint !== NOMBA_TRANSFER_ENDPOINT) throw new Error("the deployed contract reports another config");

  env.set("BANK_PROOF_CONTRACT_ID", contractId);
  mergeDeploy({
    bankProof: {
      contractId,
      wasmHash,
      deployTx,
      deployedAt: new Date().toISOString(),
      registry,
      attestors: RECLAIM_ATTESTORS,
      endpoint: NOMBA_TRANSFER_ENDPOINT,
    },
  });
  console.log(`payline_bank_proof ${contractId}`);
  console.log(`deploy tx ${deployTx}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
