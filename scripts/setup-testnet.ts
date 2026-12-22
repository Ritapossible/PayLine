/**
 * Day-1 testnet setup. Safe to run any number of times.
 *
 * For each Payline system account (treasury, anchor, settler, fees), the demo
 * agent's wallet and the live /demo wallet it:
 *   1. creates a keypair if `.env` has none (the secret goes to `.env` only, never stdout),
 *   2. funds the account with friendbot if it does not exist yet,
 *   3. adds a USDC trustline where the role holds USDC,
 *   4. tops USDC up to a target by buying it with XLM on the testnet DEX
 *      (strict-receive path payment, capped at 2% over the quoted cost).
 *
 * Public keys and the USDC contract id are written to `deploy/testnet.json`,
 * which is safe to commit.
 */
import { randomBytes } from "node:crypto";
import { formatUsdc, parseUsdc } from "@payline/shared";
import { basename } from "node:path";
import { DEPLOY_FILE, ENV_FILE, mergeDeploy, paylineEnv } from "@payline/stellar";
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
} from "@payline/stellar";

const RPC_URL = "https://soroban-testnet.stellar.org";

interface Role {
  readonly name: "admin" | "treasury" | "anchor" | "settler" | "fees" | "agent" | "liveDemo" | "relayer" | "passkeyRelayer" | "rateFeed";
  readonly envKey: string;
  /** USDC this account should hold; null means it needs no USDC trustline. */
  readonly usdcTarget: string | null;
}

const ROLES: readonly Role[] = [
  { name: "treasury", envKey: "TREASURY_SECRET", usdcTarget: "2000" },
  { name: "anchor", envKey: "ANCHOR_SECRET", usdcTarget: "1000" },
  { name: "settler", envKey: "SETTLER_SECRET", usdcTarget: null },
  { name: "fees", envKey: "FEES_SECRET", usdcTarget: "0" },
  // The wallet of the demo agent (pnpm demo:agent). It is an outside client: Payline never holds it.
  { name: "agent", envKey: "AGENT_DEMO_SECRET", usdcTarget: "20" },
  // The wallet behind the live step on /demo. Also an outside client: its secret goes only to the web
  // host's server settings (LIVE_DEMO_PAYER_SECRET), never to the API. Each live payout spends about 1 USDC.
  { name: "liveDemo", envKey: "LIVE_DEMO_PAYER_SECRET", usdcTarget: "50" },
  // Sends Circle's CCTP mint_and_forward so USDC from other chains lands in the treasury. XLM for fees only, never USDC.
  { name: "relayer", envKey: "CCTP_RELAYER_SECRET", usdcTarget: null },
  // Deploys passkey wallets and pays the fee for what they approve. XLM only; never a signer on any wallet.
  { name: "passkeyRelayer", envKey: "PASSKEY_RELAYER_SECRET", usdcTarget: null },
  // Publishes the naira's market price to Payline's SEP-40 feed. XLM for fees only; it can do nothing else.
  { name: "rateFeed", envKey: "RATE_FEED_SECRET", usdcTarget: null },
];

/**
 * The roles for this deployment. A named one (PAYLINE_ENV=hosted) also gets
 * its own registry admin (REGISTRY_ADMIN_SECRET), which stays on this machine,
 * so the treasury can sign payroll on a server without being able to invite
 * payees. TREASURY_USDC_TARGET and ANCHOR_USDC_TARGET in the env file override
 * the USDC targets (the hosted demo's treasury holds little).
 */
function rolesFor(env: EnvFile): Role[] {
  const named = paylineEnv() !== null;
  const target = (name: string, fallback: string) => {
    const value = env.get(name);
    if (value !== undefined && !/^[0-9]{1,6}$/.test(value)) throw new Error(`${name} must be a whole USDC amount`);
    return value ?? fallback;
  };
  const roles = ROLES.map((r) =>
    r.name === "treasury" ? { ...r, usdcTarget: target("TREASURY_USDC_TARGET", named ? "50" : "2000") }
    : r.name === "anchor" ? { ...r, usdcTarget: target("ANCHOR_USDC_TARGET", named ? "100" : "1000") }
    : r,
  );
  return named ? [{ name: "admin", envKey: "REGISTRY_ADMIN_SECRET", usdcTarget: null }, ...roles] : roles;
}

function keypairFor(env: EnvFile, role: Role): Keypair {
  const existing = env.get(role.envKey);
  if (existing !== undefined) return Keypair.fromSecret(existing);
  const created = Keypair.random();
  env.set(role.envKey, created.secret());
  console.log(`  created a new ${role.name} keypair (secret saved to ${basename(ENV_FILE)})`);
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
  // Top up only when at least 1 USDC short, so leftover dust from earlier runs is not chased.
  if (have + parseUsdc("1") > want) {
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
  const env = new EnvFile(ENV_FILE);
  const accounts: Record<string, string> = {};

  for (const role of rolesFor(env)) {
    console.log(`${role.name}:`);
    const keypair = keypairFor(env, role);
    accounts[role.name] = keypair.publicKey();
    await ensureFunded(role, keypair);
    if (role.usdcTarget !== null) await ensureUsdc(role, keypair, role.usdcTarget);
    console.log(`  ${keypair.publicKey()}`);
  }

  if (env.get("BANK_REF_SECRET") === undefined) {
    env.set("BANK_REF_SECRET", randomBytes(32).toString("hex"));
    console.log(`created BANK_REF_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  // SEP-10: the anchor signs login challenges with its own key (never funded,
  // never holds money) and signs tokens with a separate secret.
  if (env.get("SEP10_SIGNING_SECRET") === undefined) {
    env.set("SEP10_SIGNING_SECRET", Keypair.random().secret());
    console.log(`created SEP10_SIGNING_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  if (env.get("SEP10_JWT_SECRET") === undefined) {
    env.set("SEP10_JWT_SECRET", randomBytes(32).toString("hex"));
    console.log(`created SEP10_JWT_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  // The API has its own Stellar sign-in key and token secret, apart from the anchor's.
  if (env.get("API_SEP10_SIGNING_SECRET") === undefined) {
    env.set("API_SEP10_SIGNING_SECRET", Keypair.random().secret());
    console.log(`created API_SEP10_SIGNING_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  if (env.get("API_SESSION_SECRET") === undefined) {
    env.set("API_SESSION_SECRET", randomBytes(32).toString("hex"));
    console.log(`created API_SESSION_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  // The API signs in to the anchor (SEP-10) with its own key. It never holds money.
  if (env.get("API_ANCHOR_CLIENT_SECRET") === undefined) {
    env.set("API_ANCHOR_CLIENT_SECRET", Keypair.random().secret());
    console.log(`created API_ANCHOR_CLIENT_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  if (env.get("API_ACCOUNT_REF_SECRET") === undefined) {
    env.set("API_ACCOUNT_REF_SECRET", randomBytes(32).toString("hex"));
    console.log(`created API_ACCOUNT_REF_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  // Webhook endpoint secrets are derived from this key, so none is stored in the database.
  if (env.get("API_WEBHOOK_SECRET") === undefined) {
    env.set("API_WEBHOOK_SECRET", randomBytes(32).toString("hex"));
    console.log(`created API_WEBHOOK_SECRET (saved to ${basename(ENV_FILE)})`);
  }
  // Private receipts: the anchor and the API share it. Never change it once receipts are committed.
  if (env.get("PROOF_SECRET") === undefined) {
    env.set("PROOF_SECRET", randomBytes(32).toString("hex"));
    console.log(`created PROOF_SECRET (saved to ${basename(ENV_FILE)})`);
  }

  const usdcContractId = USDC.contractId(NETWORK_PASSPHRASE);
  env.set("USDC_ISSUER", USDC_ISSUER);
  env.set("USDC_CONTRACT_ID", usdcContractId);

  mergeDeploy({
    network: "testnet",
    networkPassphrase: NETWORK_PASSPHRASE,
    horizonUrl: HORIZON_URL,
    rpcUrl: RPC_URL,
    usdc: { code: USDC.getCode(), issuer: USDC_ISSUER, contractId: usdcContractId },
    accounts,
  });
  console.log(`wrote public setup to ${DEPLOY_FILE}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
