/**
 * Measures how many payees one payroll call can pay on Stellar testnet.
 *
 * Deploys `payroll-bench` (same per-payee work as `run_payroll`: one USDC
 * transfer to a distinct wallet and one receipt write, plus one aggregated
 * transfer to the anchor), then binary-searches the payee count with real
 * submitted transactions. Writes the result to `deploy/bench-run-limit.json`.
 *
 * Usage: pnpm bench:limit   (after `stellar contract build` in contracts/)
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { EnvFile } from "./lib/env-file.js";
import { SimulationFailed, call, deployWasm, invoke, type ResourceReport } from "./lib/soroban.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WASM = resolve(ROOT, "contracts/target/wasm32v1-none/release/payroll_bench.wasm");
const SEARCH_CEILING = 256;

const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const sym = (name: string) => xdr.ScVal.scvSymbol(name);

/** A `Leg` struct as the contract expects it: an ScMap with keys in sorted order. */
function leg(wallet: string): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym("naira_leg_usdc"), val: i128(7n) }),
    new xdr.ScMapEntry({ key: sym("ngn_out"), val: i128(1_106n) }),
    new xdr.ScMapEntry({ key: sym("usdc_leg"), val: i128(3n) }),
    new xdr.ScMapEntry({ key: sym("wallet"), val: Address.fromString(wallet).toScVal() }),
  ]);
}

/** A fresh contract address, the shape of a passkey smart wallet (no trustline needed). */
const freshWallet = () => StrKey.encodeContract(randomBytes(32));

async function attempt(
  treasury: Keypair,
  contractId: string,
  usdcContractId: string,
  anchor: string,
  payees: number,
): Promise<{ ok: true; hash: string; resources: ResourceReport } | { ok: false; reason: string }> {
  const legs = xdr.ScVal.scvVec(Array.from({ length: payees }, () => leg(freshWallet())));
  try {
    const outcome = await invoke(
      treasury,
      call(
        contractId,
        "run",
        Address.fromString(usdcContractId).toScVal(),
        Address.fromString(treasury.publicKey()).toScVal(),
        Address.fromString(anchor).toScVal(),
        nativeToScVal(BigInt(Date.now()) * 1000n + BigInt(payees), { type: "u64" }),
        i128(15_802_500_000n),
        legs,
      ),
    );
    return { ok: true, hash: outcome.hash, resources: outcome.resources };
  } catch (error) {
    const reason = error instanceof SimulationFailed ? `simulation: ${error.message.split("\n")[0]}` : String(error);
    return { ok: false, reason };
  }
}

async function main(): Promise<void> {
  const env = new EnvFile(resolve(ROOT, ".env"));
  const treasury = Keypair.fromSecret(env.require("TREASURY_SECRET"));
  const anchor = Keypair.fromSecret(env.require("ANCHOR_SECRET")).publicKey();
  const usdcContractId = env.require("USDC_CONTRACT_ID");

  const { contractId, wasmHash } = await deployWasm(treasury, readFileSync(WASM));
  console.log(`deployed payroll-bench ${contractId}`);

  let lo = 0;
  let hi = SEARCH_CEILING;
  let best: { payees: number; hash: string; resources: ResourceReport } | null = null;
  let firstFailure: { payees: number; reason: string } | null = null;

  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2); // upper middle: lo is always a known-good count
    const result = await attempt(treasury, contractId, usdcContractId, anchor, mid);
    if (result.ok) {
      console.log(`  ${mid} payees: ok  ${result.hash}`);
      best = { payees: mid, hash: result.hash, resources: result.resources };
      lo = mid;
    } else {
      console.log(`  ${mid} payees: failed (${result.reason.slice(0, 120)})`);
      if (!firstFailure || mid < firstFailure.payees) firstFailure = { payees: mid, reason: result.reason };
      hi = mid - 1;
    }
  }

  if (!best) throw new Error("no payee count succeeded");
  const output = {
    measuredAt: new Date().toISOString(),
    network: "testnet",
    contract: { id: contractId, wasmHash },
    maxPayeesPerCall: best.payees,
    successfulTx: best.hash,
    resourcesAtMax: best.resources,
    smallestFailure: firstFailure,
  };
  writeFileSync(resolve(ROOT, "deploy/bench-run-limit.json"), `${JSON.stringify(output, null, 2)}\n`);
  console.log(`max payees per call: ${best.payees}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
