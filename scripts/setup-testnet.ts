/**
 * Day-1 testnet setup. Safe to run any number of times.
 *
 * For each Payline system account (treasury, anchor, settler) it:
 *   1. creates a keypair if `.env` has none (the secret goes to `.env` only, never stdout),
 *   2. funds the account with friendbot if it does not exist yet,
 *   3. adds a USDC trustline where the role holds USDC,
 *   4. tops USDC up to a target by buying it with XLM on the testnet DEX
 *      (strict-receive path payment, capped at 2% over the quoted cost).
 *
 * Public keys and the USDC contract id are written to `deploy/testnet.json`,
 * which is safe to commit.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatUsdc, parseUsdc } from "@payline/shared";
import { EnvFile } from "./lib/env-file.js";
import {
  Asset,
  HORIZON_URL,
  Keypair,
  NETWORK_PASSPHRASE,
  Operation,
  USDC,
  USDC_ISSUER,
  balanceOf,
  fundWithFriendbot,
  horizon,
  loadAccount,
  submitClassic,
} from "./lib/stellar.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RPC_URL = "https://soroban-testnet.stellar.org";

interface Role {
  readonly name: "treasury" | "anchor" | "settler";
  readonly envKey: string;
  /** USDC this account should hold; null means it needs no USDC trustline. */
  readonly usdcTarget: string | null;
}

const ROLES: readonly Role[] = [
  { name: "treasury", envKey: "TREASURY_SECRET", usdcTarget: "2000" },
  { name: "anchor", envKey: "ANCHOR_SECRET", usdcTarget: "1000" },
  { name: "settler", envKey: "SETTLER_SECRET", usdcTarget: null },
];

function keypairFor(env: EnvFile, role: Role): Keypair {
  const existing = env.get(role.envKey);
  if (existing !== undefined) return Keypair.fromSecret(existing);
  const created = Keypair.random();
  env.set(role.envKey, created.secret());
  console.log(`  created a new ${role.name} keypair (secret saved to .env)`);
  return created;
}

async function ensureFunded(role: Role, keypair: Keypair): Promise<void> {
  if (await loadAccount(keypair.publicKey())) return;
  await fundWithFriendbot(keypair.publicKey());
  console.log(`  funded ${role.name} with friendbot`);
}

async function ensureUsdc(role: Role, keypair: Keypair, target: string): Promise<void> {
  let account = await loadAccount(keypair.publicKey());
  if (!account) throw new Error(`${role.name} account missing after funding`);

  if (balanceOf(account, USDC) === null) {
    const hash = await submitClassic(keypair, [Operation.changeTrust({ asset: USDC })]);
    console.log(`  added USDC trustline: ${hash}`);
    account = await horizon.loadAccount(keypair.publicKey());
  }

  const have = parseUsdc(balanceOf(account, USDC) ?? "0");
  const want = parseUsdc(target);
  if (have >= want) {
    console.log(`  USDC balance ${formatUsdc(have)} (target ${target})`);
    return;
  }

  const missing = formatUsdc(want - have);
  const paths = await horizon.strictReceivePaths([Asset.native()], USDC, missing).call();
  const best = [...paths.records].sort(
    (a, b) => Number(parseUsdc(a.source_amount) - parseUsdc(b.source_amount)),
  )[0];
  if (!best) throw new Error(`no testnet DEX path from XLM to ${missing} USDC`);

  const sendMax = (parseUsdc(best.source_amount) * 102n) / 100n;
  const hash = await submitClassic(keypair, [
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: formatUsdc(sendMax),
      destination: keypair.publicKey(),
      destAsset: USDC,
      destAmount: missing,
      path: best.path.map((p) =>
        p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code, p.asset_issuer),
      ),
    }),
  ]);
  console.log(`  bought ${missing} USDC for at most ${formatUsdc(sendMax)} XLM: ${hash}`);
}

async function main(): Promise<void> {
  const env = new EnvFile(resolve(ROOT, ".env"));
  const accounts: Record<string, string> = {};

  for (const role of ROLES) {
    console.log(`${role.name}:`);
    const keypair = keypairFor(env, role);
    accounts[role.name] = keypair.publicKey();
    await ensureFunded(role, keypair);
    if (role.usdcTarget !== null) await ensureUsdc(role, keypair, role.usdcTarget);
    console.log(`  ${keypair.publicKey()}`);
  }

  const usdcContractId = USDC.contractId(NETWORK_PASSPHRASE);
  env.set("USDC_ISSUER", USDC_ISSUER);
  env.set("USDC_CONTRACT_ID", usdcContractId);

  const out = resolve(ROOT, "deploy/testnet.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        network: "testnet",
        networkPassphrase: NETWORK_PASSPHRASE,
        horizonUrl: HORIZON_URL,
        rpcUrl: RPC_URL,
        usdc: { code: USDC.getCode(), issuer: USDC_ISSUER, contractId: usdcContractId },
        accounts,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`wrote public setup to ${out}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
