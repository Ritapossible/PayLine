/**
 * Live check of the standard anchor routes, driven over HTTP the way another
 * Stellar wallet or anchor would, with real USDC on testnet and the Nomba
 * sandbox for the bank:
 *
 *   A. SEP-6 withdraw with no amount: the wallet sends what it likes; the quote
 *      is fixed when the USDC arrives.
 *   B. SEP-24: the anchor's hosted form, submitted as a browser would.
 *   C. SEP-31: the wallet acts as a sending anchor with a SEP-38 quote, a
 *      sender and a receiver.
 *
 * Each ends with the receipt on chain and the Nomba transfer accepted (and,
 * with RECLAIM_ORG_SECRET set, the bank's answer proved on chain). A fresh
 * wallet is funded by Friendbot and the treasury; its leftover USDC goes back.
 * Results are saved under "sep" in deploy/testnet.json.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { HORIZON_URL, fundWithFriendbot, mergeDeploy, submitClassic } from "@payline/stellar";
import { loadEnvFile, readConfig } from "../src/config.js";
import { LOCK_WORKER, migrate } from "../src/db/index.js";
import { initDepositCursor, pollDeposits } from "../src/deposits.js";
import { createRuntime } from "../src/runtime.js";
import { smokeFeed } from "./feed.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`SEP smoke failed: ${message}`);
}

const log = (message: string) => console.log(`  ${message}`);
const config = readConfig();
const treasury = Keypair.fromSecret(process.env["TREASURY_SECRET"] ?? "");
const runtime = await createRuntime(config, log);
await migrate(runtime.db);
await initDepositCursor({ db: runtime.db, horizon: runtime.horizon, anchorAccount: config.anchor.publicKey() });

const lock = await runtime.db.connect();
const { rows: locked } = await lock.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [LOCK_WORKER]);
assert(locked[0]?.ok, "another anchor worker is running; stop it first");

const app = runtime.http(false);
await app.listen({ port: 0, host: "127.0.0.1" });
const address = app.server.address();
assert(address && typeof address === "object", "no listening address");
const BASE = `http://127.0.0.1:${address.port}`;
const USDC_ASSET = `stellar:USDC:${config.usdcIssuer}`;
const horizon = new Horizon.Server(HORIZON_URL);

const feed = smokeFeed(log);

async function work(): Promise<void> {
  await feed.tick();
  await pollDeposits({ db: runtime.db, horizon: runtime.horizon, anchorAccount: config.anchor.publicKey(), usdcIssuer: config.usdcIssuer, log });
  await runtime.sepTransactions.quoteOpenDeposits();
  await runtime.settler.tick();
  await runtime.bankProofs?.tick();
}

async function call<T>(method: string, path: string, init: { token?: string; json?: unknown; form?: Record<string, string> } = {}): Promise<{ status: number; body: T; text: string }> {
  const headers: Record<string, string> = {};
  if (init.token) headers["authorization"] = `Bearer ${init.token}`;
  let body: string | undefined;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(init.form).toString();
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // HTML pages stay text
  }
  return { status: res.status, body: parsed as T, text };
}

/** Pays the anchor's G address with a memo id, as SEP-6/24/31 wallets do. */
async function payWithMemo(from: Keypair, to: string, amount: string, memo: string): Promise<string> {
  const account = await horizon.loadAccount(from.publicKey());
  const tx = new TransactionBuilder(account, { fee: (BigInt(BASE_FEE) * 10n).toString(), networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: to, asset: runtime.usdc, amount }))
    .addMemo(Memo.id(memo))
    .setTimeout(60)
    .build();
  tx.sign(from);
  return (await horizon.submitTransaction(tx)).hash;
}

interface SepTx {
  id: string;
  kind: string;
  status: string;
  amount_in?: string;
  amount_out?: string;
  amount_fee?: string;
  stellar_transaction_id?: string | null;
  external_transaction_id?: string | null;
  withdraw_anchor_account?: string;
  withdraw_memo?: string;
  stellar_account_id?: string;
  stellar_memo?: string;
  payline?: { receipt_tx?: string | null; executed_rate?: string; gap_bps?: number };
}

/** Polls a transaction through the worker until the bank has it, then checks the receipt and the bank proof. */
async function untilBank(path: string, token: string, wrap: "transaction" | null): Promise<SepTx> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    await work();
    const res = await call<{ transaction?: SepTx } & SepTx>("GET", path, { token });
    assert(res.status === 200, `${path} answered ${res.status}: ${res.text}`);
    const t = (wrap ? res.body.transaction : res.body) as SepTx;
    if (t.status === "pending_external" || t.status === "completed") return t;
    assert(!["error", "refunded", "expired"].includes(t.status), `${t.id} ended ${t.status}: ${res.text}`);
    assert(Date.now() < deadline, `${t.id} stuck in ${t.status}`);
    await sleep(3000);
  }
}

async function proofOf(txId: string): Promise<string | null> {
  if (!config.bankProof) return null;
  for (let i = 0; i < 20; i++) {
    const { rows } = await runtime.db.query<{ bank_proof_tx: string | null; bank_proof_error: string | null }>(
      "select p.bank_proof_tx, p.bank_proof_error from payouts p join sep_transactions t on t.payout_id = p.id where t.id = $1",
      [txId],
    );
    assert(!rows[0]?.bank_proof_error, `bank proof refused: ${rows[0]?.bank_proof_error ?? ""}`);
    if (rows[0]?.bank_proof_tx) return rows[0].bank_proof_tx;
    await work();
    await sleep(3000);
  }
  throw new Error(`no bank proof on chain for ${txId}`);
}

await work(); // pin the deposit cursor before anything is sent

console.log("0. a fresh wallet with test USDC");
const wallet = Keypair.random();
await fundWithFriendbot(wallet.publicKey());
await submitClassic(wallet, [Operation.changeTrust({ asset: runtime.usdc })]);
const fundTx = await submitClassic(treasury, [Operation.payment({ destination: wallet.publicKey(), asset: runtime.usdc, amount: "6" })]);
log(`wallet ${wallet.publicKey()} holds 6 USDC (${fundTx})`);

// SEP-1 and SEP-10: find the servers, then sign in.
const toml = await call<string>("GET", "/.well-known/stellar.toml");
assert(toml.status === 200 && toml.text.includes("TRANSFER_SERVER_SEP0024") && toml.text.includes("DIRECT_PAYMENT_SERVER"), "stellar.toml lacks a transfer server");
const challenge = await call<{ transaction: string; network_passphrase: string }>("GET", `/auth?account=${wallet.publicKey()}`);
assert(challenge.status === 200, `SEP-10 challenge answered ${challenge.status}`);
const signed = TransactionBuilder.fromXDR(challenge.body.transaction, Networks.TESTNET);
signed.sign(wallet);
const session = await call<{ token: string }>("POST", "/auth", { json: { transaction: signed.toXDR() } });
assert(session.status === 200, `SEP-10 token answered ${session.status}: ${session.text}`);
const token = session.body.token;
log("signed in with SEP-10");

const bank = { first_name: "Noah", last_name: "Sophia", bank_number: "058", bank_account_number: "0554772814" };

// A. SEP-6 withdraw, no amount.
console.log("A. SEP-6 withdraw without an amount");
const kyc = await call<{ id: string }>("PUT", "/kyc/customer", { token, json: { type: "sep6-withdraw", ...bank } });
assert(kyc.status === 202, `SEP-12 answered ${kyc.status}: ${kyc.text}`);
const customer = await call<{ status: string }>("GET", "/kyc/customer?type=sep6-withdraw", { token });
assert(customer.body.status === "ACCEPTED", `SEP-12 customer is ${customer.body.status}`);
const withdraw = await call<{ id: string; account_id: string; memo: string; min_amount: number; max_amount: number }>("GET", "/sep6/withdraw?asset_code=USDC&type=bank_account", { token });
assert(withdraw.status === 200, `SEP-6 withdraw answered ${withdraw.status}: ${withdraw.text}`);
log(`${withdraw.body.id}: pay ${withdraw.body.min_amount} to ${withdraw.body.max_amount} USDC with memo ${withdraw.body.memo}`);
const depositA = await payWithMemo(wallet, withdraw.body.account_id, "1.5", withdraw.body.memo);
const a = await untilBank(`/sep6/transaction?id=${withdraw.body.id}`, token, "transaction");
assert(a.amount_in === "1.5000000", `SEP-6 amount_in is ${a.amount_in}`);
assert(a.stellar_transaction_id === depositA, "SEP-6 matched the wrong payment");
assert(a.payline?.receipt_tx, "SEP-6 has no receipt on chain");
const proofA = await proofOf(a.id);
log(`₦${a.amount_out} at ${a.payline.executed_rate}, receipt ${a.payline.receipt_tx}, Nomba ${a.external_transaction_id ?? ""}${proofA ? `, proved in ${proofA}` : ""}`);

// B. SEP-24 hosted form.
console.log("B. SEP-24 hosted form");
const interactive = await call<{ type: string; url: string; id: string }>("POST", "/sep24/transactions/withdraw/interactive", { token, json: { asset_code: "USDC" } });
assert(interactive.status === 200 && interactive.body.type === "interactive_customer_info_needed", `SEP-24 answered ${interactive.status}`);
const formUrl = new URL(interactive.body.url);
const formToken = formUrl.searchParams.get("token") ?? "";
const formPath = formUrl.pathname;
const page = await call<string>("GET", `${formPath}${formUrl.search}`);
assert(page.status === 200 && page.text.includes('name="account_number"'), "SEP-24 form did not render");
const fields = { token: formToken, bank_code: "058", account_number: bank.bank_account_number, amount: "1200" };
const check = await call<string>("POST", formPath, { form: { ...fields, step: "check" } });
assert(check.status === 200 && check.text.includes('value="confirm"'), `SEP-24 check step answered ${check.status}`);
const confirm = await call<string>("POST", formPath, { form: { ...fields, step: "confirm" } });
assert(confirm.status === 200, `SEP-24 confirm answered ${confirm.status}`);
const ready = await call<{ transaction: SepTx }>("GET", `/sep24/transaction?id=${interactive.body.id}`, { token });
const bTx = ready.body.transaction;
assert(bTx.status === "pending_user_transfer_start" && bTx.amount_in && bTx.withdraw_memo && bTx.withdraw_anchor_account, `SEP-24 is ${bTx.status}`);
log(`${bTx.id}: ₦${bTx.amount_out} for ${bTx.amount_in} USDC, memo ${bTx.withdraw_memo}`);
const depositB = await payWithMemo(wallet, bTx.withdraw_anchor_account, bTx.amount_in, bTx.withdraw_memo);
const b = await untilBank(`/sep24/transaction?id=${bTx.id}`, token, "transaction");
assert(b.stellar_transaction_id === depositB && b.payline?.receipt_tx, "SEP-24 has no receipt for the payment");
const proofB = await proofOf(b.id);
log(`receipt ${b.payline.receipt_tx}, Nomba ${b.external_transaction_id ?? ""}${proofB ? `, proved in ${proofB}` : ""}`);

// C. SEP-31, the wallet acting as a sending anchor.
console.log("C. SEP-31 receive");
const sender = await call<{ id: string }>("PUT", "/kyc/customer", { token, json: { type: "sep31-sender", first_name: "Tunde", last_name: "Bello" } });
const receiver = await call<{ id: string }>("PUT", "/kyc/customer", { token, json: { type: "sep31-receiver", ...bank } });
assert(sender.status === 202 && receiver.status === 202, "SEP-12 sender or receiver refused");
const quote = await call<{ id: string; sell_amount: string; buy_amount: string }>("POST", "/sep38/quote", {
  token,
  json: { sell_asset: USDC_ASSET, buy_asset: "iso4217:NGN", buy_amount: "1100", context: "sep31" },
});
assert(quote.status === 201, `SEP-38 quote answered ${quote.status}: ${quote.text}`);
const receive = await call<{ id: string; stellar_account_id: string; stellar_memo: string; stellar_memo_type: string }>("POST", "/sep31/transactions", {
  token,
  json: { amount: quote.body.sell_amount, asset_code: "USDC", asset_issuer: config.usdcIssuer, quote_id: quote.body.id, sender_id: sender.body.id, receiver_id: receiver.body.id },
});
assert(receive.status === 201, `SEP-31 answered ${receive.status}: ${receive.text}`);
log(`${receive.body.id}: ₦${quote.body.buy_amount} for ${quote.body.sell_amount} USDC, memo ${receive.body.stellar_memo}`);
const depositC = await payWithMemo(wallet, receive.body.stellar_account_id, quote.body.sell_amount, receive.body.stellar_memo);
const c = await untilBank(`/sep31/transactions/${receive.body.id}`, token, "transaction");
assert(c.stellar_transaction_id === depositC && c.payline?.receipt_tx, "SEP-31 has no receipt for the payment");
const proofC = await proofOf(c.id);
log(`receipt ${c.payline.receipt_tx}, Nomba ${c.external_transaction_id ?? ""}${proofC ? `, proved in ${proofC}` : ""}`);

// The wallet's leftover USDC goes back to the treasury.
const balance = (await horizon.loadAccount(wallet.publicKey())).balances.find((x) => "asset_code" in x && x.asset_code === "USDC" && x.asset_issuer === config.usdcIssuer);
const left = balance ? balance.balance : "0";
if (Number(left) > 0) await submitClassic(wallet, [Operation.payment({ destination: treasury.publicKey(), asset: runtime.usdc, amount: left })]);
log(`returned ${left} USDC to the treasury`);

const entry = (t: SepTx, deposit: string, proof: string | null) => ({
  transaction: t.id,
  status: t.status,
  amountInUsdc: t.amount_in,
  amountOutNgn: t.amount_out,
  feeUsdc: t.amount_fee,
  depositTx: deposit,
  receiptTx: t.payline?.receipt_tx ?? null,
  nombaId: t.external_transaction_id ?? null,
  ...(proof ? { bankProofTx: proof } : {}),
});
mergeDeploy({
  sep: {
    checkedAt: new Date().toISOString(),
    wallet: wallet.publicKey(),
    walletFundTx: fundTx,
    sep6WithdrawNoAmount: entry(a, depositA, proofA),
    sep24Withdraw: entry(b, depositB, proofB),
    sep31Receive: { ...entry(c, depositC, proofC), quote: quote.body.id },
  },
});
console.log("saved to deploy/testnet.json (sep)");

await app.close();
await lock.query("select pg_advisory_unlock($1)", [LOCK_WORKER]);
lock.release();
await runtime.db.end();
// zk-fetch keeps its attestor connection open; the smoke is done.
process.exit(0);
