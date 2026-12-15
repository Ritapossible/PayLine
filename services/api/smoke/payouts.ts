/**
 * Live check of the payout API end to end on Stellar testnet and the Nomba
 * sandbox, the way a developer would use it: sign in, create an API key, then
 * with the key only list banks, check a name, quote, create payouts and pay
 * their deposit addresses from the treasury.
 *
 *   A. Paid path: ₦1,500 to an ordinary GTBank account number, for which Nomba's
 *      sandbox returns a transaction id; the API follows the payout from
 *      awaiting_funds through the on-chain receipt to the bank. (Nomba's
 *      0000000201 test account returns no id and reports only by webhook.)
 *   B. Bank refusal: Nomba's "insufficient balance" test account; the API
 *      reports the payout refunded with the refund transaction.
 *
 * Needs the anchor and the API running (pnpm anchor, pnpm api).
 * Results are saved under "api" in deploy/testnet.json.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { USDC, mergeDeploy, submitClassic } from "@payline/stellar";
import { loadEnvFile } from "../src/config.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const base = (process.env["API_BASE_URL"]?.trim() || `http://localhost:${process.env["API_PORT"]?.trim() || "8788"}`).replace(/\/+$/, "");
const treasurySecret = process.env["TREASURY_SECRET"]?.trim();
if (!treasurySecret) throw new Error("TREASURY_SECRET is not set; run pnpm setup:testnet");
const treasury = Keypair.fromSecret(treasurySecret);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`payout API smoke failed: ${message}`);
}

async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as T };
}

interface Quote {
  id: string;
  amount_ngn: string;
  total_usdc: string;
  fee_usdc: string;
  executed_rate: string;
  reference_rate: string;
  reference_date: string;
  gap_bps: number;
  bank: { name: string; account_name: string };
}
interface Payout {
  id: string;
  status: string;
  reference: string;
  funding: { deposit_address: string; amount: string };
  stellar_tx: string | null;
  receipt: { tx: string; url: string } | null;
  refund_tx: string | null;
  bank_transfer_id: string | null;
  failure: string | null;
}

// Sign in as the treasury (Stellar), and create a key for this run.
const challenge = await call<{ transaction: string }>("GET", `/v1/auth/stellar?account=${treasury.publicKey()}`);
const tx = TransactionBuilder.fromXDR(challenge.body.transaction, Networks.TESTNET);
tx.sign(treasury);
const login = await call<{ token: string }>("POST", "/v1/auth/stellar", undefined, { transaction: tx.toXDR() });
assert(login.status === 200, "sign-in");
const created = await call<{ id: string; secret: string }>("POST", "/v1/api-keys", login.body.token, { name: `payout smoke ${new Date().toISOString()}` });
assert(created.status === 201, "create key");
const key = created.body.secret;
console.log(`signed in as the treasury and created key ${created.body.id}; everything below uses only the key`);

try {
  const banks = await call<{ data: { code: string; name: string }[] }>("GET", "/v1/banks");
  const gtb = banks.body.data.find((b) => b.code === "058");
  assert(gtb, "GTBank (058) not in the bank list");
  console.log(`${banks.body.data.length} banks from Nomba`);

  const run = Date.now().toString(36);

  async function pay(label: string, accountNumber: string, done: (p: Payout) => boolean): Promise<{ quote: Quote; payout: Payout; depositTx: string }> {
    const name = await call<{ account_name: string }>("POST", "/v1/bank-accounts/resolve", key, { bank_code: "058", account_number: accountNumber });
    assert(name.status === 200, `${label}: name check answered ${name.status}`);
    const quote = await call<Quote>("POST", "/v1/quotes", key, { amount_ngn: "1500", bank_code: "058", account_number: accountNumber });
    assert(quote.status === 201, `${label}: quote answered ${quote.status} ${JSON.stringify(quote.body)}`);
    const q = quote.body;
    console.log(
      `${label}: ₦${q.amount_ngn} to ${q.bank.account_name} at ${q.bank.name}: ${q.total_usdc} USDC (fee ${q.fee_usdc}), ` +
        `rate ${q.executed_rate} vs CBN ${q.reference_rate} (${q.reference_date}), gap ${q.gap_bps} bps`,
    );
    const reference = `smoke-${run}-${label}`;
    const created = await call<Payout>("POST", "/v1/payouts", key, { quote_id: q.id, reference, refund_to: treasury.publicKey() });
    assert(created.status === 201 && created.body.status === "awaiting_funds", `${label}: payout`);
    const again = await call<Payout>("POST", "/v1/payouts", key, { quote_id: q.id, reference, refund_to: treasury.publicKey() });
    assert(again.status === 200 && again.body.id === created.body.id, `${label}: same reference must return the same payout`);

    const p = created.body;
    const depositTx = await submitClassic(treasury, [Operation.payment({ destination: p.funding.deposit_address, asset: USDC, amount: p.funding.amount })]);
    console.log(`${label}: paid ${p.funding.amount} USDC to ${p.funding.deposit_address.slice(0, 12)}... in ${depositTx}`);

    const seen = new Set<string>([p.status]);
    const deadline = Date.now() + 4 * 60_000;
    for (;;) {
      const now = await call<Payout>("GET", `/v1/payouts/${p.id}`, key);
      assert(now.status === 200, `${label}: read payout`);
      if (!seen.has(now.body.status)) {
        seen.add(now.body.status);
        console.log(`${label}: ${now.body.status}`);
      }
      if (done(now.body)) return { quote: q, payout: now.body, depositTx };
      assert(now.body.status !== "needs_support", `${label}: needs_support (${now.body.failure ?? ""})`);
      assert(Date.now() < deadline, `${label}: still ${now.body.status} after 4 minutes`);
      await sleep(3000);
    }
  }

  // The public Nomba sandbox never reports a final status without an account, so the paid path
  // ends at paying_bank with Nomba's transfer id; with sandbox credentials it reaches paid.
  // paying_bank is set before the transfer call (so a crash never sends twice), so wait for the id.
  const a = await pay("paid", "0554772814", (p) => p.status === "paid" || (p.status === "paying_bank" && p.bank_transfer_id !== null));
  assert(a.payout.stellar_tx === a.depositTx, "paid: the payout must show our deposit");
  assert(a.payout.receipt?.tx, "paid: no on-chain receipt");
  assert(a.payout.bank_transfer_id, "paid: no Nomba transfer id");
  console.log(`paid: receipt ${a.payout.receipt.url}; Nomba transfer ${a.payout.bank_transfer_id}`);

  const b = await pay("refused", "0000000451", (p) => p.status === "refunded");
  assert(b.payout.refund_tx, "refused: no refund transaction");
  console.log(`refused: refunded in https://stellar.expert/explorer/testnet/tx/${b.payout.refund_tx} (${b.payout.failure ?? ""})`);

  const csv = await call<string>("GET", "/v1/payouts.csv", key);
  assert(csv.status === 200 && csv.body.includes(a.payout.id) && csv.body.includes(b.payout.id), "CSV export must list both payouts");
  console.log("CSV export lists both payouts");

  mergeDeploy({
    api: {
      checkedAt: new Date().toISOString(),
      paid: {
        payout: a.payout.id,
        status: a.payout.status,
        depositTx: a.depositTx,
        receiptTx: a.payout.receipt.tx,
        bankTransferId: a.payout.bank_transfer_id,
      },
      refused: { payout: b.payout.id, depositTx: b.depositTx, refundTx: b.payout.refund_tx },
    },
  });
  console.log("payout API smoke passed; saved under api in deploy/testnet.json");
} finally {
  await call("DELETE", `/v1/api-keys/${created.body.id}`, login.body.token);
}
