/**
 * Seeds the demo team on Stellar testnet through the payroll API, so a judge
 * can run a payroll for it from the dashboard:
 *
 *   - Ada, 70% naira to her bank, 30% USDC to her wallet
 *   - Tunde, 100% naira to his bank
 *   - Support Agent, an agent payee owned by Ada: its pay follows the split
 *     Ada sets, and its own key cannot redirect it
 *
 * Each person's key is created once and kept in the env file (never printed);
 * the accounts are funded by friendbot with a USDC trustline. Safe to run
 * again. The team is saved under "demo" in the deploy file.
 *
 * With PAYLINE_ENV=hosted (.env.hosted, deploy/hosted.json) the registry's
 * admin is REGISTRY_ADMIN_SECRET, not the treasury: invites are signed on
 * chain here with that key, which never goes to the API or a server. Point
 * API_BASE_URL at the hosted API (https://api.payline.r3ta.xyz) to seed it.
 *
 * Needs the anchor and the API running (pnpm anchor, pnpm api) and the
 * treasury set up (pnpm setup:testnet). Bank accounts default to the Nomba
 * sandbox account the smoke tests use; set DEMO_ADA_BANK or DEMO_TUNDE_BANK
 * as "<bank code>:<account number>" to use others.
 */
import { appendFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Operation, scValToNative } from "@stellar/stellar-sdk";
import { DEPLOY_FILE, ENV_FILE, USDC, balanceOf, call, fundWithFriendbot, horizon, invoke, mergeDeploy, optionAddress, payeeKind, scv, submitClassic } from "@payline/stellar";
import { loadEnvFile } from "../src/config.js";
import { seedDemoTeam, type ApiCall } from "./demo-team.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
loadEnvFile(root);
const base = (process.env["API_BASE_URL"]?.trim() || `http://localhost:${process.env["API_PORT"]?.trim() || "8788"}`).replace(/\/+$/, "");
const treasurySecret = process.env["TREASURY_SECRET"]?.trim();
if (!treasurySecret) throw new Error("TREASURY_SECRET is not set; run pnpm setup:testnet");
const treasury = Keypair.fromSecret(treasurySecret);

/** A key kept in .env: read it, or create it and append it (owner-only file). The secret is never printed. */
function keyFromEnv(name: string, label: string): Keypair {
  const existing = process.env[name]?.trim();
  if (existing) return Keypair.fromSecret(existing);
  const created = Keypair.random();
  const file = ENV_FILE;
  const missingNewline = existsSync(file) && !readFileSync(file, "utf8").endsWith("\n") && readFileSync(file, "utf8").length > 0;
  appendFileSync(file, `${missingNewline ? "\n" : ""}${name}=${created.secret()}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  process.env[name] = created.secret();
  console.log(`created ${label}'s key ${created.publicKey()} (secret saved to ${basename(ENV_FILE)} as ${name})`);
  return created;
}

async function ensureAccount(label: string, kp: Keypair): Promise<void> {
  let account = await horizon.loadAccount(kp.publicKey()).catch(() => null);
  if (!account) {
    await fundWithFriendbot(kp.publicKey());
    console.log(`funded ${label} with friendbot`);
    account = await horizon.loadAccount(kp.publicKey());
  }
  if (balanceOf(account, USDC) === null) {
    await submitClassic(kp, [Operation.changeTrust({ asset: USDC })]);
    console.log(`added a USDC trustline for ${label}`);
  }
}

function bankFromEnv(name: string): { bankCode: string; accountNumber: string } {
  const raw = process.env[name]?.trim() || "058:0554772814";
  const m = /^([0-9]{3,6}):([0-9]{10})$/.exec(raw);
  if (!m?.[1] || !m[2]) throw new Error(`${name} must look like 058:0123456789`);
  return { bankCode: m[1], accountNumber: m[2] };
}

const api: ApiCall = async <T>(method: string, path: string, token?: string, body?: unknown) => {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as T };
};

const ada = keyFromEnv("DEMO_ADA_SECRET", "Ada");
const tunde = keyFromEnv("DEMO_TUNDE_SECRET", "Tunde");
// The agent's own key: it never signs payroll, and the contract refuses it if it tries to redirect pay.
const supportAgent = keyFromEnv("DEMO_SUPPORT_AGENT_SECRET", "Support Agent");
await ensureAccount("Ada", ada);
await ensureAccount("Tunde", tunde);

// A separate admin (the hosted registry): invites are signed here, on chain, with the admin key.
const adminSecret = process.env["REGISTRY_ADMIN_SECRET"]?.trim();
const admin = adminSecret ? Keypair.fromSecret(adminSecret) : null;
const contractId = process.env["PAYLINE_CONTRACT_ID"]?.trim();
if (admin && !contractId) throw new Error("PAYLINE_CONTRACT_ID is not set; run pnpm deploy:registry");

const adaBank = bankFromEnv("DEMO_ADA_BANK");
const team = await seedDemoTeam({
  api,
  employer: treasury,
  ...(admin && contractId
    ? {
        invite: async (p: { owner: string; kind: "human" | "agent"; agent: string | null }) => {
          const landed = await invoke(admin, call(contractId, "invite_payee", scv.address(p.owner), payeeKind(p.kind === "agent" ? "Agent" : "Human"), optionAddress(p.agent)));
          const payeeId = landed.returnValue === undefined ? undefined : scValToNative(landed.returnValue);
          if (typeof payeeId !== "number") throw new Error(`invite_payee for ${p.owner} returned no payee id`);
          return { payeeId, url: `https://stellar.expert/explorer/testnet/tx/${landed.hash}` };
        },
      }
    : {}),
  members: [
    { name: "ada", owner: ada, kind: "human", nairaBps: 7000, usdcWallet: ada.publicKey(), bank: adaBank },
    { name: "tunde", owner: tunde, kind: "human", nairaBps: 10_000, usdcWallet: tunde.publicKey(), bank: bankFromEnv("DEMO_TUNDE_BANK") },
    { name: "support_agent", owner: ada, kind: "agent", agent: supportAgent.publicKey(), nairaBps: 7000, usdcWallet: ada.publicKey(), bank: adaBank },
  ],
  log: (line) => console.log(line),
});

mergeDeploy({
  demo: {
    seededAt: new Date().toISOString(),
    team: team.map((m) => ({ name: m.name, payeeId: m.payeeId, kind: m.kind, owner: m.owner, agent: m.agent, nairaBps: m.nairaBps })),
  },
});
console.log(`demo team ready; saved under demo in ${basename(DEPLOY_FILE)}`);
