/**
 * Live check of the API's sign-in and keys against a running API and real
 * Stellar testnet: the treasury account signs in with SEP-10 (an existing
 * account, so its on-chain signers and medium threshold are checked), creates
 * an API key, uses it, revokes it and sees it refused.
 *
 *   pnpm api            # in one terminal
 *   pnpm smoke:api      # in another
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { loadEnvFile } from "../src/config.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const base = (process.env["API_BASE_URL"]?.trim() || `http://localhost:${process.env["API_PORT"]?.trim() || "8788"}`).replace(/\/+$/, "");
const treasurySecret = process.env["TREASURY_SECRET"]?.trim();
if (!treasurySecret) throw new Error("TREASURY_SECRET is not set; run pnpm setup:testnet");
const treasury = Keypair.fromSecret(treasurySecret);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`API smoke failed: ${message}`);
}

async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as T };
}

const challenge = await call<{ transaction: string; network_passphrase: string }>("GET", `/v1/auth/stellar?account=${treasury.publicKey()}`);
assert(challenge.status === 200 && challenge.body.network_passphrase === Networks.TESTNET, "challenge");
const tx = TransactionBuilder.fromXDR(challenge.body.transaction, Networks.TESTNET);
tx.sign(treasury);
const signed = tx.toXDR();
const login = await call<{ token: string }>("POST", "/v1/auth/stellar", undefined, { transaction: signed });
assert(login.status === 200, `sign-in answered ${login.status}`);
const replay = await call<{ code: string }>("POST", "/v1/auth/stellar", undefined, { transaction: signed });
assert(replay.status === 401, "a used challenge must be refused");
console.log(`signed in with Stellar as ${treasury.publicKey()} (on-chain signers checked); replayed challenge refused`);

const me = await call<{ id: string; organization: { id: string }; network: string }>("GET", "/v1/me", login.body.token);
assert(me.status === 200 && me.body.network === "stellar:testnet", "me");
console.log(`account ${me.body.id}, organization ${me.body.organization.id}`);

const created = await call<{ id: string; secret: string; hint: string }>("POST", "/v1/api-keys", login.body.token, { name: "smoke test" });
assert(created.status === 201 && created.body.secret.startsWith("pl_test_"), "create key");
console.log(`created key ${created.body.id} (${created.body.hint}...)`);

const asKey = await call<{ code: string }>("GET", "/v1/api-keys", created.body.secret);
assert(asKey.status === 403 && asKey.body.code === "forbidden", "a key must not manage keys");
const revoked = await call<{ revoked_at: string }>("DELETE", `/v1/api-keys/${created.body.id}`, login.body.token);
assert(revoked.status === 200 && revoked.body.revoked_at, "revoke");
const after = await call<{ code: string }>("GET", "/v1/me", created.body.secret);
assert(after.status === 401 && after.body.code === "invalid_key", "a revoked key must be refused");
console.log("key authenticated, kept off account routes, revoked, then refused");

const methods = await call<{ privy: boolean }>("GET", "/v1/auth/methods");
console.log(`Privy sign-in ${methods.body.privy ? "on" : "off (PRIVY_APP_ID not set)"}`);
console.log("API smoke passed");
