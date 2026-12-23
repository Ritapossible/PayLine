/**
 * End-to-end check of the deployed payline_registry on testnet:
 *   1. the admin invites a payee and the payee's owner accepts with a destination,
 *   2. one payroll call pays the payee and writes a receipt with the live CBN rate,
 *   3. the admin/treasury tries to redirect the payee's pay and is refused,
 *   4. another business (the payee's owner, acting as an employer) tries to
 *      pay the treasury's payee, from its own account or the treasury's, and
 *      is refused both ways.
 *
 * The smoke payee takes 100% USDC, so no bank transfer is involved; its
 * bank_ref is the HMAC of a placeholder account that is never paid.
 * Transaction hashes are saved under "smoke" in deploy/testnet.json.
 */
import { Keypair, Operation, scValToNative, xdr } from "@stellar/stellar-sdk";
import { bankRef, fetchCbnUsdRate, formatUnits, parseUsdc } from "@payline/shared";
import { mergeDeploy, ENV_FILE } from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";
import { destination, optionAddress, payeeKind, payrollLeg, payrollSource, scv } from "@payline/stellar";
import { call, invoke, read } from "@payline/stellar";
import { USDC, balanceOf, fundWithFriendbot, horizon, loadAccount, submitClassic } from "@payline/stellar";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`smoke check failed: ${message}`);
}

async function ensureOwner(env: EnvFile): Promise<Keypair> {
  let secret = env.get("SMOKE_OWNER_SECRET");
  if (secret === undefined) {
    secret = Keypair.random().secret();
    env.set("SMOKE_OWNER_SECRET", secret);
  }
  const owner = Keypair.fromSecret(secret);
  if (!(await loadAccount(owner.publicKey()))) await fundWithFriendbot(owner.publicKey());
  const account = await horizon.loadAccount(owner.publicKey());
  if (balanceOf(account, USDC) === null) await submitClassic(owner, [Operation.changeTrust({ asset: USDC })]);
  return owner;
}

async function main(): Promise<void> {
  const env = new EnvFile(ENV_FILE);
  const contractId = env.require("PAYLINE_CONTRACT_ID");
  const treasury = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const owner = await ensureOwner(env);
  const ref = bankRef(env.require("BANK_REF_SECRET"), "058", "0000000000");
  const cbn = await fetchCbnUsdRate();
  console.log(`CBN reference ${formatUnits(cbn.rate, 7)} NGN/USD for ${cbn.rateDate}`);

  const invited = await invoke(
    treasury,
    call(contractId, "invite_payee", scv.address(treasury.publicKey()), scv.address(owner.publicKey()), payeeKind("Human"), optionAddress(null)),
  );
  const payeeId = invited.returnValue === undefined ? undefined : scValToNative(invited.returnValue);
  assert(typeof payeeId === "number", "invite_payee returned an id");
  console.log(`invited payee ${payeeId}: ${invited.hash}`);

  const accepted = await invoke(
    owner,
    call(
      contractId,
      "accept_invite",
      scv.u32(payeeId),
      destination({ nairaBps: 0, usdcWallet: owner.publicKey(), bankRef: ref }),
    ),
  );
  console.log(`owner accepted: ${accepted.hash}`);

  const before = parseUsdc(balanceOf(await horizon.loadAccount(owner.publicKey()), USDC) ?? "0");
  const runId = BigInt(Date.now());
  const gross = parseUsdc("1");
  const run = await invoke(
    treasury,
    call(
      contractId,
      "run_payroll",
      scv.address(treasury.publicKey()),
      scv.u64(runId),
      scv.u32(0),
      xdr.ScVal.scvVec([
        payrollLeg({ payeeId, grossUsdc: gross, expectedNairaBps: 0, expectedBankRef: ref, expectedUsdcWallet: owner.publicKey(), ngnOut: 0n, quoteId: "" }),
      ]),
      scv.i128(cbn.rate),
      scv.u32(cbn.rateDateNumber),
    ),
  );
  const after = parseUsdc(balanceOf(await horizon.loadAccount(owner.publicKey()), USDC) ?? "0");
  assert(after - before === gross, `payee received ${formatUnits(after - before, 7)} USDC, expected 1`);
  console.log(`payroll run ${runId} paid 1 USDC: ${run.hash}`);

  const receipt = (await read(
    treasury.publicKey(),
    contractId,
    "receipt",
    payrollSource(runId, payeeId),
  )) as Record<string, unknown>;
  assert(receipt.usdc_leg === gross, "receipt records the USDC leg");
  assert(receipt.reference_rate === cbn.rate, "receipt records the CBN rate");

  let refused = false;
  try {
    await invoke(
      treasury,
      call(
        contractId,
        "set_destination",
        scv.u32(payeeId),
        destination({ nairaBps: 0, usdcWallet: treasury.publicKey(), bankRef: ref }),
      ),
    );
  } catch {
    refused = true;
  }
  assert(refused, "the treasury must not be able to redirect a payee's pay");
  const current = (await read(treasury.publicKey(), contractId, "destination", scv.u32(payeeId))) as Record<string, unknown>;
  assert(current.usdc_wallet === owner.publicKey(), "destination is unchanged");
  console.log("treasury's attempt to redirect pay was refused; destination unchanged");

  // 4. Another employer can't pay this payee: not from its own balance (NotEmployer, #35)...
  const leg = payrollLeg({ payeeId, grossUsdc: 1n, expectedNairaBps: 0, expectedBankRef: ref, expectedUsdcWallet: owner.publicKey(), ngnOut: 0n, quoteId: "" });
  const otherRun = (employer: string) =>
    invoke(owner, call(contractId, "run_payroll", scv.address(employer), scv.u64(runId + 1n), scv.u32(0), xdr.ScVal.scvVec([leg]), scv.i128(cbn.rate), scv.u32(cbn.rateDateNumber)));
  const ownBalance = await otherRun(owner.publicKey()).then(
    () => "paid",
    (error: unknown) => String(error instanceof Error ? error.message : error),
  );
  assert(/Error\(Contract, #35\)/.test(ownBalance), `another employer must not pay this payee (got ${ownBalance.split("\n")[0]})`);
  // ...nor by naming the treasury as the employer: only the treasury can sign for it.
  const asTreasury = await otherRun(treasury.publicKey()).then(
    () => "paid",
    () => "refused",
  );
  assert(asTreasury === "refused", "another employer must not pay from the treasury's account");
  console.log("another employer's attempts to pay this payee were refused (NotEmployer, and no treasury signature)");

  mergeDeploy({
    smoke: {
      ranAt: new Date().toISOString(),
      contractId,
      payeeId,
      cbnRate: formatUnits(cbn.rate, 7),
      cbnRateDate: cbn.rateDate,
      inviteTx: invited.hash,
      acceptTx: accepted.hash,
      payrollTx: run.hash,
    },
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
