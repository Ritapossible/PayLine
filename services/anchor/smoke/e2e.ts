/**
 * Live end-to-end check of the sandbox anchor on Stellar testnet and the Nomba sandbox.
 *
 *   A. Happy path: quote ₦1,500 to a GTBank account, the treasury sends the exact
 *      USDC to the payout's muxed deposit address, the watcher matches it, the
 *      settler writes the receipt on-chain and sends the Nomba transfer.
 *   B. Bank refusal: Nomba's "insufficient balance" test account refuses the
 *      transfer, so the full USDC goes back to the payer and the on-chain
 *      receipt is marked refunded.
 *   C. Wrong amount: a deposit one unit short is never matched and is returned.
 *
 * Everything is real on testnet; the bank leg is Nomba's sandbox (no real naira).
 * Results are saved under "anchor" in deploy/testnet.json.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Keypair, Operation, scValToNative } from "@stellar/stellar-sdk";
import { USDC_DECIMALS, formatNgn, formatUnits, formatUsdc, parseNgn } from "@payline/shared";
import { loadEnvFile, readConfig } from "../src/config.js";
import { LOCK_WORKER, migrate } from "../src/db/index.js";
import { initDepositCursor, pollDeposits } from "../src/deposits.js";
import { createRuntime } from "../src/runtime.js";
import { getPayout, type PayoutRow, type PayoutStatus } from "../src/store.js";
import { ReceiptStatus, mergeDeploy, payoutSource, submitClassic } from "@payline/stellar";
import { smokeFeed } from "./feed.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`anchor smoke failed: ${message}`);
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

const feed = smokeFeed(log);

async function work(): Promise<void> {
  await feed.tick();
  await pollDeposits({ db: runtime.db, horizon: runtime.horizon, anchorAccount: config.anchor.publicKey(), usdcIssuer: config.usdcIssuer, log });
  await runtime.sepTransactions.quoteOpenDeposits();
  await runtime.settler.tick();
  await runtime.bankProofs?.tick();
}

async function until(id: string, statuses: PayoutStatus[], seconds = 120): Promise<PayoutRow> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    await work();
    const payout = await getPayout(runtime.db, id);
    assert(payout, `payout ${id} vanished`);
    if (statuses.includes(payout.status)) return payout;
    assert(payout.status !== "needs_support", `payout ${id} needs support: ${payout.failure ?? ""}`);
    assert(Date.now() < deadline, `payout ${id} stuck in ${payout.status}`);
    await sleep(3000);
  }
}

async function pay(destination: string, units: bigint): Promise<string> {
  return submitClassic(treasury, [Operation.payment({ destination, asset: runtime.usdc, amount: formatUnits(units, USDC_DECIMALS) })]);
}

async function receipt(payout: PayoutRow): Promise<Record<string, unknown>> {
  const raw = await runtime.chain.read(config.settler.publicKey(), config.contractId, "receipt", [payoutSource(payout.muxId)]);
  assert(raw, "no receipt returned");
  return scValToNative(raw) as Record<string, unknown>;
}

const runTag = Date.now().toString(36);
await work(); // pin the deposit cursor before sending anything

// A. Happy path
console.log("A. pay ₦1,500 to GTBank");
const quoteA = await runtime.quotes.createQuote({ amountKobo: parseNgn("1500"), bankCode: "058", accountNumber: "0554772814" });
log(`quote ${quoteA.id}: ${formatUsdc(quoteA.payUsdc)} + fee ${formatUsdc(quoteA.feeUsdc)} USDC, to ${quoteA.accountName}, gap ${quoteA.gapBps} bps`);
const payoutA = await runtime.quotes.createPayout({ quoteId: quoteA.id, reference: `smoke-a-${runTag}`, refundTo: treasury.publicKey() });
log(`payout ${payoutA.id}: deposit to ${payoutA.depositAddress}`);
const depositA = await pay(payoutA.depositAddress, quoteA.totalUsdc);
log(`deposit tx ${depositA}`);
const doneA = await until(payoutA.id, ["paying_bank", "paid"]);
assert(doneA.depositTx === depositA, "matched the wrong deposit");
assert(doneA.bankTransferId, "no Nomba transaction id");
const receiptA = await receipt(doneA);
assert(BigInt(String(receiptA["ngn_out"])) === quoteA.amountKobo, "receipt naira amount differs from the quote");
assert(BigInt(String(receiptA["gross_usdc"])) === quoteA.payUsdc, "receipt USDC differs from the quote");
assert(BigInt(String(receiptA["executed_rate"])) === quoteA.executedRate, "contract computed a different executed rate");
assert(Number(receiptA["status"]) === ReceiptStatus.Settled, "receipt should stay Settled until the bank confirms");
log(`receipt on-chain (${doneA.recordTx ?? ""}), Nomba ${doneA.bankStatus ?? ""} ${doneA.bankTransferId}`);

// A2. With RECLAIM_ORG_SECRET set, the transfer went through Reclaim's attestor and its signed claim goes on chain.
let bankProofA: { tx: string; claimId: string; transferId: string; status: string; attestor: string } | null = null;
if (config.bankProof) {
  console.log("A2. the bank's answer, proved with zkTLS and checked on chain");
  let row: { bank_proof_tx: string | null; bank_proof_error: string | null } | undefined;
  for (let i = 0; i < 20; i++) {
    await work();
    ({ rows: [row] } = await runtime.db.query<{ bank_proof_tx: string | null; bank_proof_error: string | null }>(
      "select bank_proof_tx, bank_proof_error from payouts where id = $1",
      [doneA.id],
    ));
    if (row?.bank_proof_tx || row?.bank_proof_error) break;
    await sleep(3000);
  }
  assert(!row?.bank_proof_error, `bank proof refused: ${row?.bank_proof_error ?? ""}`);
  assert(row?.bank_proof_tx, "the transfer has no bank proof on chain");
  const raw = await runtime.chain.read(config.settler.publicKey(), config.bankProof.contractId, "proof", [payoutSource(doneA.muxId)]);
  const onChain = (raw ? scValToNative(raw) : null) as { transfer_id: string; status: string; amount_kobo: bigint; claim_id: Uint8Array; attestor: Uint8Array } | null;
  assert(onChain, "payline_bank_proof holds no proof for the payout");
  assert(onChain.transfer_id === doneA.bankTransferId, "the proved transfer is not the one the anchor recorded");
  assert(onChain.amount_kobo === quoteA.amountKobo, "the proved amount differs from the receipt");
  bankProofA = {
    tx: row.bank_proof_tx,
    claimId: Buffer.from(onChain.claim_id).toString("hex"),
    transferId: onChain.transfer_id,
    status: onChain.status,
    attestor: `0x${Buffer.from(onChain.attestor).toString("hex")}`,
  };
  log(`proof on chain (${bankProofA.tx}): Nomba ${bankProofA.status} ${bankProofA.transferId}, signed by ${bankProofA.attestor}`);
}

// B. Bank refuses: the USDC comes back and the receipt says refunded
console.log("B. bank refuses (Nomba insufficient-balance test account)");
const quoteB = await runtime.quotes.createQuote({ amountKobo: parseNgn("1000"), bankCode: "058", accountNumber: "0000000451" });
const payoutB = await runtime.quotes.createPayout({ quoteId: quoteB.id, reference: `smoke-b-${runTag}`, refundTo: treasury.publicKey() });
const depositB = await pay(payoutB.depositAddress, quoteB.totalUsdc);
const doneB = await until(payoutB.id, ["refunded"]);
const receiptB = await receipt(doneB);
assert(Number(receiptB["status"]) === ReceiptStatus.Refunded, `receipt status is ${String(receiptB["status"])}, expected Refunded`);
log(`deposit ${depositB}, refund ${doneB.refundTx ?? ""}, receipt marked refunded`);

// C. Wrong amount: never matched, returned to the sender
console.log("C. deposit one unit short");
const quoteC = await runtime.quotes.createQuote({ amountKobo: parseNgn("200"), bankCode: "058", accountNumber: "0554772814" });
const payoutC = await runtime.quotes.createPayout({ quoteId: quoteC.id, reference: `smoke-c-${runTag}`, refundTo: treasury.publicKey() });
const depositC = await pay(payoutC.depositAddress, quoteC.totalUsdc - 1n);
let strayRefund: string | null = null;
for (let i = 0; i < 40 && strayRefund === null; i++) {
  await work();
  const { rows } = await runtime.db.query<{ refund_tx: string | null }>("select refund_tx from deposits where tx_hash = $1", [depositC]);
  strayRefund = rows[0]?.refund_tx ?? null;
  if (strayRefund === null) await sleep(3000);
}
assert(strayRefund, "short deposit was not returned");
const stillWaiting = await getPayout(runtime.db, payoutC.id);
assert(stillWaiting?.status === "awaiting_funds", "a short deposit must not fund the payout");
log(`short deposit ${depositC} returned in ${strayRefund}; payout still awaiting funds`);

mergeDeploy({
  anchor: {
    checkedAt: new Date().toISOString(),
    account: config.anchor.publicKey(),
    bankRail: runtime.rail.canQueryStatus ? "nomba sandbox (credentials)" : "nomba public sandbox",
    paid: {
      payout: doneA.id,
      amountNgn: formatNgn(quoteA.amountKobo),
      totalUsdc: formatUsdc(quoteA.totalUsdc),
      depositAddress: doneA.depositAddress,
      depositTx: depositA,
      recordTx: doneA.recordTx,
      nombaId: doneA.bankTransferId,
      bankStatus: doneA.bankStatus,
      gapBps: quoteA.gapBps,
      ...(bankProofA ? { transferRef: `pl-po-${doneA.muxId}`, bankProof: bankProofA } : {}),
    },
    bankRefused: { payout: doneB.id, depositTx: depositB, refundTx: doneB.refundTx, receipt: "Refunded" },
    wrongAmount: { payout: payoutC.id, depositTx: depositC, refundTx: strayRefund },
  },
});
console.log("saved to deploy/testnet.json (anchor)");

await lock.query("select pg_advisory_unlock($1)", [LOCK_WORKER]);
lock.release();
await runtime.db.end();
// zk-fetch keeps its attestor connection open; the smoke is done.
process.exit(0);
