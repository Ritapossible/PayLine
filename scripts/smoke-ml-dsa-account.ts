/**
 * Post-quantum treasury account on testnet (Protocol 30, ML-DSA-65):
 *   1. deploys payline_ml_dsa_verifier (once; reused after),
 *   2. deploys a treasury account whose owner is an ML-DSA-65 key, with a
 *      5 USDC daily limit, and funds it with 10 USDC,
 *   3. the ML-DSA owner sends 3 USDC: allowed,
 *   4. a different ML-DSA key signs the same payment in the owner's name:
 *      refused (its public key doesn't match the owner's commitment),
 *   5. the owner's next 3 USDC: refused, 6 is over the 5 USDC limit,
 *   6. the owner raises the limit to 10 USDC,
 *   7. the owner sends 3 USDC, then the last 4 back: the account is empty.
 *
 * Every approval is checked on chain by the host's verify_sig_ml_dsa_65.
 * The ML-DSA keys are made in this script and never saved.
 *
 * Build first: cd contracts && stellar contract build --package payline-ml-dsa-verifier.
 * Needs `pnpm deploy:treasury-kit` and the usual testnet setup (TREASURY_SECRET,
 * USDC_CONTRACT_ID, PAYLINE_CONTRACT_ID). Hashes go under "mlDsaSmoke" in deploy/testnet.json.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Address, Contract, Keypair, nativeToScVal, scValToNative, type xdr } from "@stellar/stellar-sdk";
import {
  ENV_FILE,
  LEDGERS_PER_DAY,
  NETWORK_PASSPHRASE,
  ROOT,
  deployTreasuryAccount,
  deployWasm,
  invoke,
  mergeDeploy,
  mlDsaKeygen,
  mlDsaSigner,
  parseTreasuryConfig,
  readContract,
  sendWithTreasuryAuth,
  server,
  treasuryConstructorArgs,
  type TreasurySigner,
} from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const USDC = (whole: number) => BigInt(whole) * 10_000_000n;
const WASM = resolve(ROOT, "contracts/target/wasm32v1-none/release/payline_ml_dsa_verifier.wasm");

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`smoke check failed: ${message}`);
}

async function main(): Promise<void> {
  const env = new EnvFile(ENV_FILE);
  const feePayer = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const usdc = env.require("USDC_CONTRACT_ID");
  const registry = env.require("PAYLINE_CONTRACT_ID");
  const kit = {
    thresholdPolicy: env.require("TREASURY_KIT_THRESHOLD_POLICY"),
    spendingPolicy: env.require("TREASURY_KIT_SPENDING_POLICY"),
    accountWasmHash: env.require("TREASURY_KIT_ACCOUNT_WASM_HASH"),
  };
  const net = { server, networkPassphrase: NETWORK_PASSPHRASE, feePayer };
  const hashes: Record<string, string> = {};
  const addr = (a: string) => Address.fromString(a).toScVal();
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

  let verifier = env.get("TREASURY_KIT_ML_DSA_VERIFIER");
  if (!verifier) {
    const deployed = await deployWasm(feePayer, readFileSync(WASM));
    verifier = deployed.contractId;
    env.set("TREASURY_KIT_ML_DSA_VERIFIER", verifier);
    mergeDeploy({ treasuryKit: { mlDsaVerifier: verifier, mlDsaVerifierDeployTx: deployed.deployTx } });
    hashes.deployVerifier = deployed.deployTx;
    console.log(`1. payline_ml_dsa_verifier ${verifier}: ${deployed.deployTx}`);
  } else console.log(`1. payline_ml_dsa_verifier ${verifier} (already deployed)`);

  const ownerKeys = mlDsaKeygen();
  const owner = mlDsaSigner(verifier, ownerKeys);
  const created = await deployTreasuryAccount({
    ...net,
    accountWasmHash: kit.accountWasmHash,
    constructorArgs: treasuryConstructorArgs({
      owner: owner.signer,
      registry,
      usdc,
      thresholdPolicy: kit.thresholdPolicy,
      spendingPolicy: kit.spendingPolicy,
      spendingLimit: USDC(5),
      periodLedgers: LEDGERS_PER_DAY,
    }),
  });
  const account = created.contractId;
  hashes.deploy = created.hash;
  hashes.fund = (await invoke(feePayer, new Contract(usdc).call("transfer", addr(feePayer.publicKey()), addr(account), i128(USDC(10))))).hash;
  console.log(`2. account ${account} owned by an ML-DSA-65 key, 5 USDC/day: ${created.hash}; funded 10 USDC: ${hashes.fund}`);

  const rules = parseTreasuryConfig(account, await readContract(net, account, "treasury_config"));
  const send = (signer: TreasurySigner, op: xdr.Operation) => sendWithTreasuryAuth({ ...net, operation: op, rules, signer });
  const pay = (amount: bigint) => new Contract(usdc).call("transfer", addr(account), addr(feePayer.publicKey()), i128(amount));
  const refused = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));

  hashes.ownerPays = (await send(owner, pay(USDC(3)))).hash;
  console.log(`3. ML-DSA owner sent 3 USDC: ${hashes.ownerPays}`);

  // Same signer entry as the owner, but signed by another ML-DSA key.
  const impostor: TreasurySigner = { signer: owner.signer, sign: mlDsaSigner(verifier, mlDsaKeygen()).sign };
  const forged = await refused(send(impostor, pay(USDC(1))));
  assert(forged !== null, "another ML-DSA key can't sign for the owner");
  // ExternalVerificationFailed (#3003) in OpenZeppelin's smart account: the verifier said no.
  assert(forged.includes("Error(Contract, #3003)"), `refused for another reason: ${forged.split("\n")[0]}`);
  console.log(`4. another ML-DSA key signing as the owner: refused (${forged.split("\n")[0]?.slice(0, 120)})`);

  const over = await refused(send(owner, pay(USDC(3))));
  assert(over !== null, "a payment over the limit is refused");
  // The spending policy refuses inside __check_auth (step 7 shows it is the limit: the same payment passes once it is raised).
  assert(over.includes("Error(Auth, InvalidAction)") && !over.includes("#3003"), `refused for another reason: ${over.split("\n")[0]}`);
  console.log("5. owner's next 3 USDC refused: 6 is over the 5 USDC limit");

  hashes.raiseLimit = (await send(owner, new Contract(account).call("set_treasury_limit", i128(USDC(10))))).hash;
  console.log(`6. owner raised the limit to 10 USDC: ${hashes.raiseLimit}`);

  hashes.ownerPaysAgain = (await send(owner, pay(USDC(3)))).hash;
  hashes.returnFunds = (await send(owner, pay(USDC(4)))).hash;
  const left = scValToNative(await readContract(net, usdc, "balance", addr(account))) as bigint;
  assert(left === 0n, "the account is empty again");
  console.log(`7. owner sent 3 USDC (${hashes.ownerPaysAgain}) and the last 4 back (${hashes.returnFunds})`);

  mergeDeploy({ mlDsaSmoke: { account, verifier, ranAt: new Date().toISOString(), ...hashes } });
  console.log("done: every approval checked on chain with ML-DSA-65 (verify_sig_ml_dsa_65), limit enforced");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
