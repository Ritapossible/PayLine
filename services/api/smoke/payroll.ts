/**
 * Live check of the payroll API on Stellar testnet and the Nomba sandbox, the
 * way the dashboard and payee app will use it. The API never signs: each step
 * comes back as a prepared transaction that this script signs with the right
 * person's key and sends back.
 *
 *   1. The employer signs in with the treasury account and invites a new payee.
 *   2. The payee signs in with their own new account, registers a bank account
 *      (name checked by the anchor) and accepts with 70% naira, 30% USDC.
 *   3. The employer tries to set the payee's destination and is refused.
 *   4. The employer previews a 5 USDC run, signs it with the treasury and sends it.
 *   5. The payee's wallet gets the USDC leg; the anchor reads the receipt and
 *      sends the naira leg to the bank. The public Nomba sandbox never reports a
 *      final status without an account, so the naira leg ends at paying_bank;
 *      with sandbox credentials it reaches paid.
 *
 * Needs the anchor and the API running (pnpm anchor, pnpm api), and the
 * treasury funded (pnpm setup:testnet). Results are saved under "payroll" in
 * deploy/testnet.json.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { formatUnits, parseUsdc } from "@payline/shared";
import { USDC, balanceOf, fundWithFriendbot, horizon, mergeDeploy, submitClassic } from "@payline/stellar";
import { loadEnvFile } from "../src/config.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const base = (process.env["API_BASE_URL"]?.trim() || `http://localhost:${process.env["API_PORT"]?.trim() || "8788"}`).replace(/\/+$/, "");
const treasurySecret = process.env["TREASURY_SECRET"]?.trim();
if (!treasurySecret) throw new Error("TREASURY_SECRET is not set; run pnpm setup:testnet");
const treasury = Keypair.fromSecret(treasurySecret);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`payroll API smoke failed: ${message}`);
}

async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as T };
}

interface Prepared {
  id: string;
  kind: string;
  status: string;
  source: string;
  hash: string;
  xdr: string;
  network_passphrase: string;
  max_time: string;
  url: string | null;
  error_code: string | null;
  payee_id: number | null;
}
interface Leg {
  payee_id: number;
  status: string;
  usdc_leg_usdc: string;
  naira_leg_usdc: string;
  amount_ngn: string;
  executed_rate: string | null;
  gap_bps: number | null;
  bank_reference: string | null;
  bank_transfer_id: string | null;
  failure: string | null;
}
interface Run {
  id: string;
  run_id: string;
  status: string;
  reference_rate: string;
  reference_date: string;
  totals: { gross_usdc: string; fee_usdc: string; total_usdc: string; amount_ngn: string };
  legs: Leg[];
  transactions: Prepared[];
}

async function signIn(kp: Keypair): Promise<string> {
  const challenge = await call<{ transaction: string; network_passphrase: string }>("GET", `/v1/auth/stellar?account=${kp.publicKey()}`);
  assert(challenge.status === 200, `challenge for ${kp.publicKey()} answered ${challenge.status}`);
  const tx = TransactionBuilder.fromXDR(challenge.body.transaction, challenge.body.network_passphrase);
  tx.sign(kp);
  const login = await call<{ token: string }>("POST", "/v1/auth/stellar", undefined, { transaction: tx.toXDR() });
  assert(login.status === 200, `sign-in answered ${login.status}`);
  return login.body.token;
}

/** Signs a prepared transaction with its source's key, unchanged, and sends it back. */
async function signAndSend(label: string, token: string, signer: Keypair, t: Prepared): Promise<Prepared> {
  assert(t.source === signer.publicKey(), `${label}: prepared for ${t.source}, not ${signer.publicKey()}`);
  const tx = TransactionBuilder.fromXDR(t.xdr, t.network_passphrase);
  tx.sign(signer);
  const sent = await call<Prepared>("POST", `/v1/transactions/${t.id}/submit`, token, { envelope: tx.toXDR() });
  assert(sent.status === 200, `${label}: submit answered ${sent.status} ${JSON.stringify(sent.body)}`);
  let now = sent.body;
  const deadline = Date.now() + 90_000;
  while (now.status === "submitting" || now.status === "pending") {
    assert(Date.now() < deadline, `${label}: still ${now.status} after 90 seconds`);
    await sleep(3000);
    now = (await call<Prepared>("GET", `/v1/transactions/${t.id}`, token)).body;
  }
  assert(now.status === "succeeded", `${label}: ${now.status} (${now.error_code ?? ""})`);
  console.log(`${label}: ${now.url ?? now.hash}`);
  return now;
}

async function usdcBalance(publicKey: string): Promise<bigint> {
  return parseUsdc(balanceOf(await horizon.loadAccount(publicKey), USDC) ?? "0");
}

// 1. The employer invites a new payee.
const owner = Keypair.random();
await fundWithFriendbot(owner.publicKey());
await submitClassic(owner, [Operation.changeTrust({ asset: USDC })]);
console.log(`new payee account ${owner.publicKey()}, funded by friendbot with a USDC trustline`);

const employer = await signIn(treasury);
const invite = await call<Prepared>("POST", "/v1/payees", employer, { owner: owner.publicKey(), kind: "human" });
assert(invite.status === 201, `invite answered ${invite.status} ${JSON.stringify(invite.body)}`);
const invited = await signAndSend("invite (treasury signs as admin)", employer, treasury, invite.body);
const payeeId = invited.payee_id;
assert(typeof payeeId === "number", "the invite must report the new payee's id");

// 2. The payee registers a bank account and accepts.
const payee = await signIn(owner);
const bank = await call<{ bank_ref: string; bank_name: string; account_name: string }>("POST", "/v1/bank-accounts", payee, {
  bank_code: "058",
  account_number: "0554772814",
});
assert(bank.status === 201, `bank account answered ${bank.status} ${JSON.stringify(bank.body)}`);
console.log(`payee's bank: ${bank.body.account_name} at ${bank.body.bank_name}`);
const accept = await call<Prepared>("POST", `/v1/payees/${payeeId}/accept`, payee, {
  naira_bps: 7000,
  usdc_wallet: owner.publicKey(),
  bank_ref: bank.body.bank_ref,
});
assert(accept.status === 201, `accept answered ${accept.status} ${JSON.stringify(accept.body)}`);
const accepted = await signAndSend("accept (payee signs)", payee, owner, accept.body);

// 3. Only the owner may set a destination.
const redirect = await call<{ error: { code: string } }>("PUT", `/v1/payees/${payeeId}/destination`, employer, {
  naira_bps: 0,
  usdc_wallet: treasury.publicKey(),
});
assert(redirect.status === 403, `the employer's redirect must be refused, got ${redirect.status}`);
console.log("employer's attempt to redirect the payee's pay was refused");

// 4. Preview, sign and send the run.
const before = await usdcBalance(owner.publicKey());
const preview = await call<Run>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: payeeId, gross_usdc: "5" }] });
assert(preview.status === 201, `preview answered ${preview.status} ${JSON.stringify(preview.body)}`);
const run = preview.body;
const leg = run.legs[0];
assert(leg && run.transactions.length === 1, "one leg in one transaction");
console.log(
  `preview: ${run.totals.gross_usdc} USDC + fee ${run.totals.fee_usdc} = ${run.totals.total_usdc}; ` +
    `₦${leg.amount_ngn} at ${leg.executed_rate ?? "?"} vs CBN ${run.reference_rate} (${run.reference_date}), gap ${leg.gap_bps ?? "?"} bps`,
);
const chunks: Prepared[] = [];
for (const t of run.transactions) chunks.push(await signAndSend(`run_payroll chunk (treasury signs)`, employer, treasury, t));

// 5. Follow the run.
const after = await usdcBalance(owner.publicKey());
assert(after - before === parseUsdc(leg.usdc_leg_usdc), `payee got ${formatUnits(after - before, 7)} USDC, expected ${leg.usdc_leg_usdc}`);
console.log(`payee's wallet received the USDC leg: ${leg.usdc_leg_usdc} USDC`);

const seen = new Set<string>();
const deadline = Date.now() + 4 * 60_000;
let final: Run;
for (;;) {
  final = (await call<Run>("GET", `/v1/payroll-runs/${run.id}`, employer)).body;
  const l = final.legs[0];
  assert(l, "run lost its leg");
  if (!seen.has(`${final.status}/${l.status}`)) {
    seen.add(`${final.status}/${l.status}`);
    console.log(`run ${final.status}, naira leg ${l.status}`);
  }
  if (l.status === "paid" || (l.status === "paying_bank" && l.bank_transfer_id !== null)) break;
  assert(!["needs_support", "refunded", "failed"].includes(l.status), `naira leg ${l.status} (${l.failure ?? ""})`);
  assert(Date.now() < deadline, `naira leg still ${l.status} after 4 minutes`);
  await sleep(3000);
}

mergeDeploy({
  payroll: {
    checkedAt: new Date().toISOString(),
    payeeId,
    runId: run.run_id,
    inviteTx: invited.hash,
    acceptTx: accepted.hash,
    runTxs: chunks.map((c) => c.hash),
    legStatus: final.legs[0]?.status,
    bankTransferId: final.legs[0]?.bank_transfer_id,
    bankReference: final.legs[0]?.bank_reference,
  },
});
console.log("payroll API smoke passed; saved under payroll in deploy/testnet.json");
