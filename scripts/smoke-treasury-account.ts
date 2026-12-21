/**
 * End-to-end check of the passkey treasury account on testnet:
 *   1. deploys a treasury account owned by a passkey, with a 5 USDC daily limit,
 *   2. funds it with 10 USDC from the demo treasury,
 *   3. the passkey adds an API key,
 *   4. the API key tries a bare USDC transfer: refused, because an API key may
 *      only authorize the registry's run_payroll and the transfers it makes,
 *   5. the passkey sends 3 USDC: allowed,
 *   6. the passkey tries 3 more: refused, because 6 is over the limit,
 *   7. the passkey raises the limit to 10 USDC,
 *   8. the passkey sends the 3 USDC again: allowed,
 *   9. the passkey removes the API key,
 *  10. the passkey sends the last 4 USDC back.
 *
 * An API key paying through run_payroll needs a registry whose treasury is
 * this account; the contract tests cover that (contracts/treasury_account).
 *
 * The "passkey" here is a P-256 key held in this script, signing the same
 * WebAuthn data a browser passkey would. It proves the contracts and the
 * client, not a real authenticator; the web page does that part.
 *
 * Needs `pnpm deploy:treasury-kit` first, plus USDC_CONTRACT_ID,
 * PAYLINE_CONTRACT_ID and TREASURY_SECRET from the usual testnet setup.
 * Transaction hashes are saved under "treasurySmoke" in deploy/testnet.json.
 */
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { resolve } from "node:path";
import { Address, Contract, Keypair, nativeToScVal, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { formatUnits } from "@payline/shared";
import {
  LEDGERS_PER_DAY,
  NETWORK_PASSPHRASE,
  ROOT,
  apiKeySigner,
  deployTreasuryAccount,
  mergeDeploy,
  p256PublicKeyFromSpki,
  parseTreasuryConfig,
  passkeyKeyData,
  passkeySigner,
  readContract,
  sendWithTreasuryAuth,
  server,
  treasuryConstructorArgs,
  type TreasurySigner,
} from "@payline/stellar";
import { invoke } from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const USDC = (whole: number) => BigInt(whole) * 10_000_000n;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`smoke check failed: ${message}`);
}

/** A software passkey: signs WebAuthn data the way a browser passkey would. */
function softwarePasskey(verifier: string): TreasurySigner {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
  const keyData = passkeyKeyData(p256PublicKeyFromSpki(spki), randomBytes(16));
  const rpIdHash = createHash("sha256").update("localhost").digest();
  let counter = 0;
  return passkeySigner(verifier, keyData, async (challenge) => {
    counter += 1;
    const authenticatorData = Buffer.concat([
      rpIdHash,
      Buffer.from([0x05]), // user present + user verified
      Buffer.from([0, 0, 0, counter]),
    ]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(challenge).toString("base64url"),
        origin: "http://localhost",
      }),
    );
    const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    return {
      signature: new Uint8Array(nodeSign("sha256", signed, { key: privateKey, dsaEncoding: "der" })),
      authenticatorData,
      clientDataJSON,
    };
  });
}

async function main(): Promise<void> {
  const env = new EnvFile(resolve(ROOT, ".env"));
  const feePayer = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const usdc = env.require("USDC_CONTRACT_ID");
  const registry = env.require("PAYLINE_CONTRACT_ID");
  const kit = {
    webauthnVerifier: env.require("TREASURY_KIT_WEBAUTHN_VERIFIER"),
    ed25519Verifier: env.require("TREASURY_KIT_ED25519_VERIFIER"),
    thresholdPolicy: env.require("TREASURY_KIT_THRESHOLD_POLICY"),
    spendingPolicy: env.require("TREASURY_KIT_SPENDING_POLICY"),
    accountWasmHash: env.require("TREASURY_KIT_ACCOUNT_WASM_HASH"),
  };
  const net = { server, networkPassphrase: NETWORK_PASSPHRASE, feePayer };
  const hashes: Record<string, string> = {};
  const addr = (a: string) => Address.fromString(a).toScVal();
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

  const owner = softwarePasskey(kit.webauthnVerifier);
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
  console.log(`1. treasury account ${account}: ${created.hash}`);

  const rules = parseTreasuryConfig(account, await readContract(net, account, "treasury_config"));
  // treasury_limit returns the policy's state (limit, period, spending history); the limit is one field of it.
  const limit = async () => (scValToNative(await readContract(net, account, "treasury_limit")) as { spending_limit: bigint }).spending_limit;
  assert((await limit()) === USDC(5), "the limit starts at 5 USDC");

  const funded = await invoke(feePayer, new Contract(usdc).call("transfer", addr(feePayer.publicKey()), addr(account), i128(USDC(10))));
  hashes.fund = funded.hash;
  console.log(`2. funded with 10 USDC: ${funded.hash}`);

  const send = (signer: TreasurySigner, op: xdr.Operation) => sendWithTreasuryAuth({ ...net, operation: op, rules, signer });
  const self = (method: string, ...args: xdr.ScVal[]) => new Contract(account).call(method, ...args);
  const pay = (amount: bigint) => new Contract(usdc).call("transfer", addr(account), addr(feePayer.publicKey()), i128(amount));

  const apiKey = Keypair.random();
  const api = apiKeySigner(kit.ed25519Verifier, apiKey);
  hashes.addApiKey = (await send(owner, self("add_api_key", api.signer))).hash;
  console.log(`3. passkey added an API key: ${hashes.addApiKey}`);

  const bare = await send(api, pay(USDC(1))).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  assert(bare !== null, "an API key can't send USDC outside run_payroll");
  // PayrollOnly (#4105) in treasury_account: refused for being outside payroll, not for another reason.
  assert(bare.includes("Error(Contract, #4105)"), `refused for another reason: ${bare.split("\n")[0]}`);
  console.log("4. API key's bare transfer refused by the account's check (API keys only run payroll)");

  hashes.ownerPays = (await send(owner, pay(USDC(3)))).hash;
  console.log(`5. passkey sent 3 USDC: ${hashes.ownerPays}`);

  const overLimit = await send(owner, pay(USDC(3))).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  assert(overLimit !== null, "a payment over the limit is refused");
  // The spending policy refuses inside the account's __check_auth, which the host reports as an auth
  // failure. Step 8 shows it is the limit: the same signer, call and amount go through once only the limit changes.
  assert(overLimit.includes("Error(Auth, InvalidAction)"), `refused for another reason: ${overLimit.split("\n")[0]}`);
  console.log("6. passkey's next 3 USDC refused by the account's check (6 is over the 5 USDC limit)");

  hashes.raiseLimit = (await send(owner, self("set_treasury_limit", i128(USDC(10))))).hash;
  assert((await limit()) === USDC(10), "the limit is now 10 USDC");
  console.log(`7. passkey raised the limit to 10 USDC: ${hashes.raiseLimit}`);

  hashes.ownerPaysAgain = (await send(owner, pay(USDC(3)))).hash;
  console.log(`8. passkey sent 3 USDC under the new limit: ${hashes.ownerPaysAgain}`);

  hashes.removeApiKey = (await send(owner, self("remove_api_key", api.signer))).hash;
  console.log(`9. passkey removed the API key: ${hashes.removeApiKey}`);

  hashes.returnFunds = (await send(owner, pay(USDC(4)))).hash;
  const left = scValToNative(await readContract(net, usdc, "balance", addr(account))) as bigint;
  assert(left === 0n, "the account is empty again");
  console.log(`10. passkey sent the last 4 USDC back: ${hashes.returnFunds}`);

  mergeDeploy({ treasurySmoke: { account, ranAt: new Date().toISOString(), ...hashes } });
  console.log(`done: ${formatUnits(USDC(10), 7)} USDC in and out, limit enforced on chain`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
