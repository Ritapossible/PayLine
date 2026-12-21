/**
 * Live check of private receipts on Stellar testnet: a payout reaches paid, the
 * anchor commits its receipt to the contract's private-receipt tree, the API
 * proves the receipt's rate, date, gap, fee and naira band without naming it,
 * and the contract's verify_receipt_proof accepts the proof and refuses it
 * once any bound is changed. The check is a simulation, as a stranger would
 * run it with only the contract id: nothing is submitted for it.
 *
 * Needs the anchor and the API running with the same PROOF_SECRET. The public
 * Nomba sandbox never reports paid, so run the anchor with
 * SANDBOX_ASSUME_PAID_AFTER_SECONDS (sandbox only) to let the payout reach paid.
 * Results are saved under "privateReceipt" in deploy/testnet.json.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { USDC, mergeDeploy, read, server, submitClassic } from "@payline/stellar";
import { loadEnvFile } from "../src/config.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const base = (process.env["API_BASE_URL"]?.trim() || `http://localhost:${process.env["API_PORT"]?.trim() || "8788"}`).replace(/\/+$/, "");
const treasurySecret = process.env["TREASURY_SECRET"]?.trim();
if (!treasurySecret) throw new Error("TREASURY_SECRET is not set; run pnpm setup:testnet");
const treasury = Keypair.fromSecret(treasurySecret);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`private receipt smoke failed: ${message}`);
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
  executed_rate: string;
  reference_date: string;
  gap_bps: number;
  fee_usdc: string;
}
interface Payout {
  id: string;
  status: string;
  funding: { deposit_address: string; amount: string };
  receipt: { tx: string; url: string } | null;
  failure: string | null;
}
interface Claim {
  root: string;
  rate_min: string;
  rate_max: string;
  reference_date: number;
  max_gap_bps: number;
  max_fee_usdc: string;
  ngn_min: string;
  ngn_max: string;
  context: string;
  receipt_tag: string;
}
interface ProofAnswer {
  contract_id: string;
  proof: { a: string; b: string; c: string };
  claim: Claim;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] as xdr.ScVal })),
  );
const u256 = (hex: string) => nativeToScVal(BigInt(hex), { type: "u256" });
const i128 = (v: string) => nativeToScVal(BigInt(v), { type: "i128" });

const proofScVal = (p: ProofAnswer["proof"]) =>
  struct({ a: xdr.ScVal.scvBytes(Buffer.from(p.a, "hex")), b: xdr.ScVal.scvBytes(Buffer.from(p.b, "hex")), c: xdr.ScVal.scvBytes(Buffer.from(p.c, "hex")) });
const claimScVal = (c: Claim) =>
  struct({
    root: u256(c.root),
    rate_min: i128(c.rate_min),
    rate_max: i128(c.rate_max),
    reference_date: nativeToScVal(c.reference_date, { type: "u32" }),
    max_gap_bps: nativeToScVal(c.max_gap_bps, { type: "i32" }),
    max_fee_usdc: i128(c.max_fee_usdc),
    ngn_min: i128(c.ngn_min),
    ngn_max: i128(c.ngn_max),
    context: u256(c.context),
    receipt_tag: u256(c.receipt_tag),
  });

async function verifyOnChain(contractId: string, answer: ProofAnswer, claim: Claim): Promise<boolean> {
  return (await read(treasury.publicKey(), contractId, "verify_receipt_proof", proofScVal(answer.proof), claimScVal(claim))) === true;
}

/**
 * The transaction that put the receipt in the tree: the ReceiptCommitted event whose root is the claim's
 * root (the root right after this receipt went in, when nothing was committed since). Null if not found.
 */
async function commitTxFor(contractId: string, root: string): Promise<string | null> {
  const want = BigInt(root);
  const filters = [{ type: "contract" as const, contractIds: [contractId] }];
  // The commit happened minutes ago; about three hours back is plenty. The RPC scans a window of
  // ledgers per request, so a page can be short or empty before the end: follow the cursor.
  const latest = await server.getLatestLedger();
  let r = await server.getEvents({ startLedger: Math.max(1, latest.sequence - 2_000), filters, limit: 200 });
  for (let page = 0; page < 10; page++) {
    for (const e of r.events) {
      const name = e.topic[0];
      if (!name || scValToNative(name) !== "receipt_committed") continue;
      if ((scValToNative(e.value) as { root?: bigint }).root === want) return e.txHash;
    }
    if (!r.cursor) break;
    r = await server.getEvents({ cursor: r.cursor, filters, limit: 200 });
  }
  return null;
}

// Sign in as the treasury (Stellar), and create a key for this run.
const challenge = await call<{ transaction: string }>("GET", `/v1/auth/stellar?account=${treasury.publicKey()}`);
const tx = TransactionBuilder.fromXDR(challenge.body.transaction, Networks.TESTNET);
tx.sign(treasury);
const login = await call<{ token: string }>("POST", "/v1/auth/stellar", undefined, { transaction: tx.toXDR() });
assert(login.status === 200, "sign-in");
const created = await call<{ id: string; secret: string }>("POST", "/v1/api-keys", login.body.token, { name: `private receipt smoke ${new Date().toISOString()}` });
assert(created.status === 201, "create key");
const key = created.body.secret;

try {
  // 1. A paid payout.
  const quote = await call<Quote>("POST", "/v1/quotes", key, { amount_ngn: "1500", bank_code: "058", account_number: "0554772814" });
  assert(quote.status === 201, `quote answered ${quote.status} ${JSON.stringify(quote.body)}`);
  const q = quote.body;
  const made = await call<Payout>("POST", "/v1/payouts", key, { quote_id: q.id, reference: `zk-${Date.now().toString(36)}`, refund_to: treasury.publicKey() });
  assert(made.status === 201, `payout answered ${made.status}`);
  const p = made.body;
  const depositTx = await submitClassic(treasury, [Operation.payment({ destination: p.funding.deposit_address, asset: USDC, amount: p.funding.amount })]);
  console.log(`payout ${p.id}: ₦${q.amount_ngn} at ${q.executed_rate} (${q.reference_date}), deposit ${depositTx}`);

  let payout: Payout = p;
  const seen = new Set<string>();
  const deadline = Date.now() + 6 * 60_000;
  while (payout.status !== "paid") {
    assert(!["needs_support", "refunded", "expired"].includes(payout.status), `payout ${payout.status} (${payout.failure ?? ""})`);
    assert(Date.now() < deadline, `payout still ${payout.status} after 6 minutes; is the anchor running with SANDBOX_ASSUME_PAID_AFTER_SECONDS?`);
    await sleep(3000);
    payout = (await call<Payout>("GET", `/v1/payouts/${p.id}`, key)).body;
    if (!seen.has(payout.status)) {
      seen.add(payout.status);
      console.log(`payout ${payout.status}`);
    }
  }
  assert(payout.receipt, "paid payout has no receipt");

  // 2. A proof with bounds around the receipt, once the anchor has committed it.
  const rate = Number(q.executed_rate);
  const bounds = {
    rate_min: String(Math.floor(rate) - 5),
    rate_max: String(Math.ceil(rate) + 5),
    max_gap_bps: String(q.gap_bps + 25),
    max_fee_usdc: "0.1",
    amount_ngn_min: "1000",
    amount_ngn_max: "2000",
    context: `0x${randomBytes(31).toString("hex")}`,
  };
  const query = new URLSearchParams(bounds).toString();
  let answer: ProofAnswer | undefined;
  while (!answer) {
    const r = await call<ProofAnswer & { code?: string; message?: string }>("GET", `/v1/receipts/${p.id}/private-proof?${query}`, key);
    if (r.status === 200) answer = r.body;
    else {
      assert(r.body.code === "receipt_not_committed" || r.body.code === "receipt_not_paid", `proof answered ${r.status} ${r.body.code}: ${r.body.message}`);
      assert(Date.now() < deadline, `receipt still ${r.body.code} after 6 minutes`);
      await sleep(5000);
    }
  }
  console.log(`proof made for root ${answer.claim.root.slice(0, 18)}..., tag ${answer.claim.receipt_tag.slice(0, 18)}...`);
  console.log(`claim: rate ${bounds.rate_min}..${bounds.rate_max}, CBN date ${answer.claim.reference_date}, gap ≤ ${bounds.max_gap_bps} bps, fee ≤ ${bounds.max_fee_usdc} USDC, ₦${bounds.amount_ngn_min}..₦${bounds.amount_ngn_max}`);

  // 3. The contract checks it, as anyone with only the contract id would.
  assert(await verifyOnChain(answer.contract_id, answer, answer.claim), "verify_receipt_proof refused the proof");
  console.log("verify_receipt_proof: true");
  const narrower = { ...answer.claim, ngn_min: (BigInt(answer.claim.ngn_min) + 1n).toString() };
  assert(!(await verifyOnChain(answer.contract_id, answer, narrower)), "verify_receipt_proof accepted a changed ngn_min");
  console.log("verify_receipt_proof with ngn_min changed by one kobo: false");
  const otherContext = { ...answer.claim, context: `0x${randomBytes(31).toString("hex")}` };
  assert(!(await verifyOnChain(answer.contract_id, answer, otherContext)), "verify_receipt_proof accepted another context");
  console.log("verify_receipt_proof with another checker's context: false");

  // The RPC indexes events a few ledgers behind, so look again for up to a minute.
  let commitTx = await commitTxFor(answer.contract_id, answer.claim.root);
  for (let i = 0; !commitTx && i < 12; i++) {
    await sleep(5000);
    commitTx = await commitTxFor(answer.contract_id, answer.claim.root);
  }
  assert(commitTx, `no ReceiptCommitted event with root ${answer.claim.root}`);
  console.log(`committed to the tree in ${commitTx}`);

  mergeDeploy({
    privateReceipt: {
      checkedAt: new Date().toISOString(),
      payout: p.id,
      depositTx,
      receiptTx: payout.receipt.tx,
      commitTx,
      contractId: answer.contract_id,
      proof: answer.proof,
      claim: answer.claim,
    },
  });
  console.log("private receipt smoke passed; saved under privateReceipt in deploy/testnet.json");
} finally {
  await call("DELETE", `/v1/api-keys/${created.body.id}`, login.body.token);
}
