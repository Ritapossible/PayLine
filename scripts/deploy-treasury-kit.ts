/**
 * Deploys the shared parts of the passkey treasury account to testnet: the
 * passkey (WebAuthn) and API-key (Ed25519) verifiers, the threshold and
 * spending-limit policies, and the account's own code. Every employer's
 * treasury account uses these, so they are deployed once. Each employer then
 * gets their own account instance (see `pnpm smoke:treasury-account` or the
 * passkey page on the web app).
 *
 * Build first, in contracts/treasury_account:
 *   stellar contract build
 *
 * Testnet only. The fee payer is TREASURY_SECRET from `pnpm setup:testnet`.
 * Ids are saved under "treasuryKit" in deploy/testnet.json and as
 * TREASURY_KIT_* lines in .env.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { ROOT, deployWasm, mergeDeploy, uploadWasm } from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const RELEASE = resolve(ROOT, "contracts/treasury_account/target/wasm32v1-none/release");
const wasm = (name: string) => readFileSync(resolve(RELEASE, `${name}.wasm`));

async function main(): Promise<void> {
  const env = new EnvFile(resolve(ROOT, ".env"));
  const feePayer = Keypair.fromSecret(env.require("TREASURY_SECRET"));

  const deployed: Record<string, string> = {};
  for (const [key, name, envKey] of [
    ["webauthnVerifier", "payline_webauthn_verifier", "TREASURY_KIT_WEBAUTHN_VERIFIER"],
    ["ed25519Verifier", "payline_ed25519_verifier", "TREASURY_KIT_ED25519_VERIFIER"],
    ["thresholdPolicy", "payline_threshold_policy", "TREASURY_KIT_THRESHOLD_POLICY"],
    ["spendingPolicy", "payline_spending_limit_policy", "TREASURY_KIT_SPENDING_POLICY"],
  ] as const) {
    const { contractId, deployTx } = await deployWasm(feePayer, wasm(name));
    deployed[key] = contractId;
    env.set(envKey, contractId);
    console.log(`${name} ${contractId} (${deployTx})`);
  }

  // The account itself is deployed per employer; only its code goes up here.
  const accountWasmHash = (await uploadWasm(feePayer, wasm("payline_treasury_account"))).toString("hex");
  env.set("TREASURY_KIT_ACCOUNT_WASM_HASH", accountWasmHash);
  console.log(`payline_treasury_account code ${accountWasmHash}`);

  mergeDeploy({ treasuryKit: { ...deployed, accountWasmHash, deployedAt: new Date().toISOString() } });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
