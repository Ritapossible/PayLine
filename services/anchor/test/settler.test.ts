import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Asset, Keypair, StrKey, type Transaction, xdr } from "@stellar/stellar-sdk";
import { BankRailError, type Bank, type BankRail, type ResolvedAccount, type TransferRequest, type TransferResult } from "@payline/bank-rail";
import { parseNgn, parseUnits, type ReferenceRate } from "@payline/shared";
import { ChainBusy, ChainOpFailed, ChainRejected, SimulationRefused, type Chain } from "../src/chain.js";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { QuoteService } from "../src/quotes.js";
import { Settler } from "../src/settler.js";
import { getPayout, transition, type PayoutRow } from "../src/store.js";
import { needsAttention, retryPayout, retryStrayRefund } from "../src/support.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];
const CONTRACT = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";
const WALLET_C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

class Rail implements BankRail {
  readonly provider = "test";
  canQueryStatus = true;
  sendError: BankRailError | undefined;
  readonly sent: TransferRequest[] = [];
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    return Promise.resolve({ bankCode, accountNumber, accountName: "ADA OKAFOR" });
  }
  sendTransfer(request: TransferRequest): Promise<TransferResult> {
    this.sent.push(request);
    if (this.sendError) return Promise.reject(this.sendError);
    return Promise.resolve({ provider: "test", reference: request.reference, providerId: "tr-1", state: "pending", providerStatus: "PROCESSING", amountKobo: request.amountKobo });
  }
  getTransfer(reference: string): Promise<TransferResult> {
    return Promise.resolve({ provider: "test", reference, providerId: "tr-1", state: "pending", providerStatus: "PROCESSING", amountKobo: parseNgn("50000") });
  }
}

/** Records what the settler would send; `fail` decides, per step kind, how a step ends. */
class ScriptedChain {
  readonly ops: string[] = [];
  readonly fail = new Map<string, () => Error>();
  /** Failures for payments to one destination, whatever the step. */
  readonly failTo = new Map<string, () => Error>();
  #last = "";
  #to = "";
  once(subject: string, kind: string, prepare: () => Promise<Transaction>): Promise<string> {
    this.#to = "";
    return prepare().then(() => {
      const failure = this.fail.get(kind) ?? this.failTo.get(this.#to);
      if (failure) throw failure();
      this.ops.push(`${kind}:${this.#last}`);
      return String(this.ops.length).padStart(64, "0");
    });
  }
  prepareContractCall(_signer: Keypair, _contractId: string, method: string): Promise<Transaction> {
    this.#last = method;
    return Promise.resolve({} as Transaction);
  }
  preparePayTo(_signer: Keypair, to: string, _asset: Asset, amount: bigint): Promise<Transaction> {
    this.#to = to;
    this.#last = StrKey.isValidContract(to) ? `sac.transfer ${amount} -> ${to}` : `payment ${amount} -> ${to}`;
    return Promise.resolve({} as Transaction);
  }
  /** Whether the registry answers that a receipt exists for the payout. */
  receiptExists = false;
  read(): Promise<xdr.ScVal | undefined> {
    if (this.receiptExists) return Promise.resolve(xdr.ScVal.scvVoid());
    return Promise.reject(new SimulationRefused("HostError: Error(Contract, #13)"));
  }
}

const rate: ReferenceRate = {
  rate: parseUnits("1397.0317", 7),
  rateDate: "2026-12-14",
  rateDateNumber: 20261214,
  sourceUrl: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
  sourceSha256: "ab".repeat(32),
  fetchedAt: "2026-12-15T09:00:00Z",
};

describe.skipIf(!url)("settler retries, refunds and support", () => {
  let db: Db;
  let rail: Rail;
  let chain: ScriptedChain;
  const anchor = Keypair.random();
  const payer = Keypair.random().publicKey();
  const quotes = () =>
    new QuoteService({ db, rail, referenceRate: () => Promise.resolve(rate), bankRefSecret: "k".repeat(32), anchorAccount: anchor.publicKey(), spreadBps: 100, feeBps: 50, quoteTtlSeconds: 300 });
  const settler = () =>
    new Settler({
      db,
      chain: chain as unknown as Chain,
      rail,
      contractId: CONTRACT,
      settler: Keypair.random(),
      anchor,
      feesAccount: Keypair.random().publicKey(),
      usdc: new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
      senderName: "Payline",
    });

  async function funded(reference: string): Promise<PayoutRow> {
    const q = quotes();
    const quote = await q.createQuote({ amountKobo: parseNgn("50000"), bankCode: "058", accountNumber: "0123456789" });
    const payout = await q.createPayout({ quoteId: quote.id, reference });
    return transition(db, payout.id, "awaiting_funds", "funded", { depositTx: "ef".repeat(32), depositFrom: payer });
  }
  async function strayDeposit(op: string, from: string): Promise<void> {
    await db.query(
      `insert into deposits (operation_id, tx_hash, paging_token, from_account, amount_usdc, disposition, reason, received_at)
       values ($1, $2, '1', $3, 5, 'refund_due', 'stray', now())`,
      [op, "ab".repeat(32), from],
    );
  }

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    rail = new Rail();
    chain = new ScriptedChain();
    await db.query("truncate deposits, payouts, quotes, chain_ops restart identity cascade");
  });

  it("commits receipts paid before private receipts were on, once each, and leaves ones the tree refuses alone", async () => {
    const withProofs = new Settler({
      db,
      chain: chain as unknown as Chain,
      rail,
      contractId: CONTRACT,
      settler: Keypair.random(),
      anchor,
      feesAccount: Keypair.random().publicKey(),
      usdc: new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
      senderName: "Payline",
      proofSecret: "p".repeat(32),
    });
    const earlier = await funded("b3-earlier-paid");
    await db.query("update payouts set status = 'paid', deposit_tx = null where id = $1", [earlier.id]);
    const done = await funded("b3-already-committed");
    await db.query("update payouts set status = 'paid' where id = $1", [done.id]);
    // done's commit already landed: the anchor knows from its own record and asks nothing.
    await db.query(
      "insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status) values ($1, 'commit_receipt', $2, 'x', now(), 'succeeded')",
      [done.id, "cd".repeat(32)],
    );
    await withProofs.tick();
    expect(chain.ops).toEqual(["commit_receipt:commit_receipt"]);

    // Already in the tree (committed by an earlier run): not asked again by this process.
    await db.query("delete from chain_ops");
    chain.ops.length = 0;
    chain.fail.set("commit_receipt", () => new SimulationRefused("HostError: Error(Contract, #21)"));
    await withProofs.tick();
    chain.fail.clear();
    await withProofs.tick();
    expect(chain.ops).toEqual([]);

    // Without PROOF_SECRET nothing is committed.
    await settler().tick();
    expect(chain.ops).toEqual([]);
  });

  it("waits out an RPC outage instead of parking the payout for support", async () => {
    const payout = await funded("b3-busy");
    chain.fail.set("record_payout", () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
    await settler().tick();
    let after = await getPayout(db, payout.id);
    expect(after).toMatchObject({ status: "funded", attempts: 1, lastError: expect.stringMatching(/fetch failed/) as unknown });
    expect(after?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());

    // Held back until its delay passes, then it goes through and the count starts over.
    chain.fail.clear();
    await settler().tick();
    expect((await getPayout(db, payout.id))?.status).toBe("funded");
    await db.query("update payouts set next_attempt_at = now() - interval '1 second' where id = $1", [payout.id]);
    chain.fail.set("record_payout", () => new ChainBusy("not confirmed yet"));
    await settler().tick();
    expect((await getPayout(db, payout.id))?.attempts).toBe(2);
    await db.query("update payouts set next_attempt_at = null where id = $1", [payout.id]);
    chain.fail.clear();
    await settler().tick();
    after = await getPayout(db, payout.id);
    expect(after?.status).not.toBe("funded");
    expect(after?.status).not.toBe("needs_support");
    expect(after?.attempts).toBe(0);
  });

  it("refunds a funded payout whose receipt the network keeps refusing, once the chain shows no receipt", async () => {
    const payout = await funded("b3-refused-refund");
    chain.fail.set("record_payout", () => new ChainRejected("record_payout was refused: txFailed", "txFailed"));
    for (let i = 0; i < 5; i++) {
      await settler().tick();
      await db.query("update payouts set next_attempt_at = null where id = $1", [payout.id]);
    }
    // Moved to refunding and refunded in the same pass of the worker.
    expect(await getPayout(db, payout.id)).toMatchObject({ status: "refunded", failure: expect.stringMatching(/receipt could not be written/) as unknown });
    expect(chain.ops.some((o) => o.startsWith("refund:payment"))).toBe(true);
    expect(chain.ops.some((o) => o.startsWith("mark_refunded"))).toBe(false);
  });

  it("stops after repeated refusals when a receipt exists, and an operator sends it back to the step it stopped in", async () => {
    chain.receiptExists = true;
    const payout = await funded("b3-refused");
    chain.fail.set("record_payout", () => new ChainRejected("record_payout was refused: txFailed", "txFailed"));
    for (let i = 0; i < 5; i++) {
      await settler().tick();
      await db.query("update payouts set next_attempt_at = null where id = $1", [payout.id]);
    }
    const stopped = await getPayout(db, payout.id);
    expect(stopped).toMatchObject({ status: "needs_support", supportFrom: "funded" });
    expect((await needsAttention(db))["payouts"]).toHaveLength(1);

    await db.query(
      "insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status) values ($1, 'record_payout', $2, 'x', now(), 'failed')",
      [payout.id, "99".repeat(32)],
    );
    const { payout: back, retiredOps } = await retryPayout(db, payout.id);
    expect(back).toMatchObject({ status: "funded", failure: null, supportFrom: null, attempts: 0 });
    expect(retiredOps).toBe(1);
    await expect(retryPayout(db, payout.id)).rejects.toThrow(/not needs_support/);
  });

  it("refunds at once when the receipt landed and failed, with no receipt on chain", async () => {
    const payout = await funded("b3-failed");
    chain.fail.set("record_payout", () => new ChainOpFailed("record_payout failed on-chain", "aa".repeat(32)));
    await settler().tick();
    expect((await getPayout(db, payout.id))?.status).toBe("refunded");
    expect(chain.ops.some((o) => o.startsWith("refund:payment"))).toBe(true);
  });

  it("leaves a failed receipt for a person when the chain cannot say whether a receipt exists", async () => {
    const payout = await funded("b3-unsure");
    chain.read = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }));
    chain.fail.set("record_payout", () => new ChainOpFailed("record_payout failed on-chain", "aa".repeat(32)));
    await settler().tick();
    expect(await getPayout(db, payout.id)).toMatchObject({ status: "needs_support", supportFrom: "funded" });
    const { payout: refunding } = await retryPayout(db, payout.id, { refund: true });
    expect(refunding.status).toBe("refunding");
  });

  it("looks a duplicate-reference transfer up instead of refunding it", async () => {
    const payout = await funded("b11");
    rail.sendError = new BankRailError("duplicate_reference", "transfer pl-po-1: DUPLICATE_REFERENCE", { provider: "test" });
    await settler().tick(); // funded -> settled -> paying_bank, the transfer answer is "duplicate"
    const after = await getPayout(db, payout.id);
    expect(after).toMatchObject({ status: "paying_bank", bankStatus: "unknown" });
    expect(chain.ops.some((o) => o.startsWith("refund"))).toBe(false);
  });

  it("refunds a payout and a stray deposit to a contract wallet by SAC transfer", async () => {
    const payout = await funded("b4-payout");
    await db.query("update payouts set deposit_from = $2 where id = $1", [payout.id, WALLET_C]);
    await transition(db, payout.id, "funded", "refunding");
    await strayDeposit("op-c", WALLET_C);
    await settler().tick();
    const total = (await quotes().createQuote({ amountKobo: parseNgn("50000"), bankCode: "058", accountNumber: "0123456789" })).totalUsdc;
    expect(chain.ops).toEqual([`refund:sac.transfer 5 -> ${WALLET_C}`, `refund:sac.transfer ${total} -> ${WALLET_C}`]);
    expect((await getPayout(db, payout.id))?.status).toBe("refunded");
  });

  it("parks a refund that keeps failing, without starving the rest of the queue", async () => {
    const stuck = Keypair.random().publicKey();
    for (let i = 0; i < 20; i++) await strayDeposit(`op-stuck-${String(i).padStart(2, "0")}`, stuck);
    await strayDeposit("op-good", payer);
    // Each stuck refund lands and fails (no USDC trustline): straight to refund_failed.
    chain.failTo.set(stuck, () => new ChainOpFailed("refund failed on-chain", "cc".repeat(32)));
    await settler().tick(); // the oldest 20, all stuck
    await settler().tick(); // the good one is next, not starved
    const { rows } = await db.query<{ disposition: string; n: number }>("select disposition, count(*)::int as n from deposits group by disposition order by disposition collate \"C\"");
    expect(rows).toEqual([
      { disposition: "refund_failed", n: 20 },
      { disposition: "refunded", n: 1 },
    ]);
    expect(await retryStrayRefund(db, "op-stuck-00")).toEqual({ retiredOps: 0 });
    const { rows: back } = await db.query("select disposition from deposits where operation_id = 'op-stuck-00'");
    expect(back).toEqual([{ disposition: "refund_due" }]);
  });

  it("counts refusals of a stray refund and leaves passing trouble uncounted", async () => {
    await strayDeposit("op-r", payer);
    chain.fail.set("refund", () => new ChainBusy("network busy"));
    await settler().tick();
    let { rows } = await db.query("select disposition, refund_attempts from deposits where operation_id = 'op-r'");
    expect(rows).toEqual([{ disposition: "refund_due", refund_attempts: 0 }]);
    chain.fail.set("refund", () => new ChainRejected("refund was refused: txNoAccount", "txNoAccount"));
    for (let i = 0; i < 5; i++) await settler().tick();
    ({ rows } = await db.query("select disposition, refund_attempts from deposits where operation_id = 'op-r'"));
    expect(rows).toEqual([{ disposition: "refund_failed", refund_attempts: 5 }]);
  });
});
