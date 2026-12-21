import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, MuxedAccount, Account } from "@stellar/stellar-sdk";
import type { Bank, BankRail, ResolvedAccount, TransferResult } from "@payline/bank-rail";
import { parseNgn, parseUnits, type ReferenceRate } from "@payline/shared";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { applyPayment, decide, initDepositCursor, type IncomingPayment } from "../src/deposits.js";
import { QuoteError, QuoteService } from "../src/quotes.js";
import { TransitionError, armPayout, disarmPayout, getPayout, nameTransaction, transition, type PayoutRow } from "../src/store.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];
const anchor = Keypair.random().publicKey();
const payer = Keypair.random().publicKey();

/** Answers bank list and lookups from fixed data; never transfers. */
class FixedRail implements BankRail {
  readonly provider = "fixed";
  readonly canQueryStatus = false;
  lookups = 0;
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    this.lookups++;
    return Promise.resolve({ bankCode, accountNumber, accountName: "ADA OKAFOR" });
  }
  sendTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
  getTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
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

describe.skipIf(!url)("anchor with Postgres", () => {
  let db: Db;
  let now = new Date("2026-12-15T10:00:00Z");
  const service = () =>
    new QuoteService({
      db,
      rail: new FixedRail(),
      referenceRate: () => Promise.resolve(rate),
      bankRefSecret: "k".repeat(32),
      anchorAccount: anchor,
      spreadBps: 100,
      feeBps: 50,
      quoteTtlSeconds: 300,
      now: () => now,
    });

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    now = new Date("2026-12-15T10:00:00Z");
    await db.query("truncate deposits, payouts, quotes, chain_ops, cursors restart identity cascade");
  });

  async function newPayout(reference = "inv-1"): Promise<{ payout: PayoutRow; total: bigint }> {
    const s = service();
    const quote = await s.createQuote({ amountKobo: parseNgn("50000"), bankCode: "058", accountNumber: "0123456789" });
    const payout = await s.createPayout({ quoteId: quote.id, reference, refundTo: payer });
    return { payout, total: quote.totalUsdc };
  }

  function payment(payout: PayoutRow, amountUsdc: bigint, overrides: Partial<IncomingPayment> = {}): IncomingPayment {
    return {
      operationId: `op-${Math.random()}`,
      pagingToken: "100",
      txHash: "aa".repeat(32),
      from: payer,
      muxId: payout.muxId,
      memoId: null,
      amountUsdc,
      receivedAt: now,
      ...overrides,
    };
  }

  it("stores a firm quote with the account name, price and reference rate", async () => {
    const quote = await service().createQuote({ amountKobo: parseNgn("50000"), bankCode: "058", accountNumber: "0123456789" });
    expect(quote.id).toMatch(/^qt_[0-9A-Z]{26}$/);
    expect(quote.accountName).toBe("ADA OKAFOR");
    expect(quote.bankName).toBe("GTBank");
    expect(quote.payUsdc).toBe(361_516_854n);
    expect(quote.feeUsdc).toBe(1_807_585n);
    expect(quote.referenceDate).toBe("2026-12-14");
    expect(quote.bankRef).toHaveLength(32);
    expect(quote.expiresAt.toISOString()).toBe("2026-12-15T10:05:00.000Z");
  });

  it("refuses a bank code that is not on the provider's list", async () => {
    await expect(service().createQuote({ amountKobo: parseNgn("500"), bankCode: "999", accountNumber: "0123456789" })).rejects.toMatchObject({
      code: "unknown_bank",
    });
  });

  it("gives each payout its own muxed deposit address on the anchor", async () => {
    const { payout } = await newPayout();
    const muxed = MuxedAccount.fromAddress(payout.depositAddress, "0");
    expect(muxed.baseAccount().accountId()).toBe(anchor);
    expect(muxed.id()).toBe(payout.muxId.toString());
    expect(payout.depositAddress).toBe(new MuxedAccount(new Account(anchor, "0"), payout.muxId.toString()).accountId());
    expect(payout.status).toBe("awaiting_funds");
  });

  it("treats a repeated reference as the same payout, and a reused one as a conflict", async () => {
    const s = service();
    const quote = await s.createQuote({ amountKobo: parseNgn("500"), bankCode: "058", accountNumber: "0123456789" });
    const first = await s.createPayout({ quoteId: quote.id, reference: "inv-7", refundTo: payer });
    const again = await s.createPayout({ quoteId: quote.id, reference: "inv-7", refundTo: payer });
    expect(again.id).toBe(first.id);

    const other = await s.createQuote({ amountKobo: parseNgn("600"), bankCode: "058", accountNumber: "0123456789" });
    await expect(s.createPayout({ quoteId: other.id, reference: "inv-7", refundTo: payer })).rejects.toMatchObject({ code: "reference_conflict" });
    await expect(s.createPayout({ quoteId: quote.id, reference: "inv-8" })).rejects.toMatchObject({ code: "quote_used" });
  });

  it("refuses expired quotes and bad inputs", async () => {
    const s = service();
    const quote = await s.createQuote({ amountKobo: parseNgn("500"), bankCode: "058", accountNumber: "0123456789" });
    await expect(s.createPayout({ quoteId: quote.id, reference: "bad ref" })).rejects.toBeInstanceOf(QuoteError);
    await expect(s.createPayout({ quoteId: quote.id, reference: "x", refundTo: "GBAD" })).rejects.toMatchObject({ code: "invalid_refund_address" });
    now = new Date("2026-12-15T10:05:00Z");
    await expect(s.createPayout({ quoteId: quote.id, reference: "late" })).rejects.toMatchObject({ code: "quote_expired" });
  });

  it("funds a payout on an exact, in-time deposit, once", async () => {
    const { payout, total } = await newPayout();
    const p = payment(payout, total);
    expect(await applyPayment(db, "c", p)).toEqual({ kind: "match", payoutId: payout.id });
    expect(await applyPayment(db, "c", p)).toBeNull(); // replay
    const funded = await getPayout(db, payout.id);
    expect(funded?.status).toBe("funded");
    expect(funded?.depositFrom).toBe(payer);
    const { rows } = await db.query("select paging_token from cursors where name = 'c'");
    expect(rows[0]).toEqual({ paging_token: "100" });
  });

  it("sets the deposit cursor once, after the latest payment, and refuses to guess once payouts exist", async () => {
    let latest = "500";
    const horizon = {
      payments: () => ({ forAccount: () => ({ order: () => ({ limit: () => ({ call: () => Promise.resolve({ records: [{ paging_token: latest }] }) }) }) }) }),
    } as unknown as Parameters<typeof initDepositCursor>[0]["horizon"];
    const o = { db, horizon, anchorAccount: "GANCHOR", cursorName: "w" };
    expect(await initDepositCursor(o)).toBe("500");
    latest = "900";
    expect(await initDepositCursor(o)).toBe("500"); // kept, never moved past unread payments

    await newPayout();
    await expect(initDepositCursor({ ...o, cursorName: "fresh" })).rejects.toThrow(/payouts exist/);
  });

  it("marks wrong amounts, late deposits and second deposits for refund", async () => {
    const { payout, total } = await newPayout();
    expect(await applyPayment(db, "c", payment(payout, total - 1n))).toMatchObject({ kind: "refund", payoutId: payout.id });
    expect(await applyPayment(db, "c", payment(payout, total + 1n))).toMatchObject({ kind: "refund" });
    expect(await applyPayment(db, "c", payment(payout, total))).toMatchObject({ kind: "match" });
    expect(await applyPayment(db, "c", payment(payout, total))).toMatchObject({ kind: "refund", reason: "payout is funded" });

    const late = await newPayout("inv-late");
    const after = new Date(late.payout.fundsDeadline.getTime() + 1);
    expect(await applyPayment(db, "c", payment(late.payout, late.total, { receivedAt: after }))).toMatchObject({
      kind: "refund",
      reason: "arrived after the funds deadline",
    });
    const { rows } = await db.query("select count(*)::int as n from deposits where disposition = 'refund_due'");
    expect(rows[0]).toEqual({ n: 4 });
  });

  it("refunds deposits to an unknown muxed id and ignores plain-address payments", async () => {
    const { payout } = await newPayout();
    expect(await applyPayment(db, "c", payment(payout, 5n, { muxId: 999_999n }))).toMatchObject({ kind: "refund", payoutId: null });
    expect(await applyPayment(db, "c", payment(payout, 5n, { muxId: null }))).toBeNull();
    const { rows } = await db.query("select count(*)::int as n from deposits");
    expect(rows[0]).toEqual({ n: 1 });
  });

  it("matches a plain-address payment whose memo id is a payout's muxed id, as SEP wallets pay", async () => {
    const { payout, total } = await newPayout();
    expect(await applyPayment(db, "c", payment(payout, total, { muxId: null, memoId: payout.muxId }))).toEqual({ kind: "match", payoutId: payout.id });
    const { rows } = await db.query("select status, deposit_tx from payouts where id = $1", [payout.id]);
    expect(rows[0]).toMatchObject({ status: "funded" });
    const memo = await db.query("select memo_id::text as memo from deposits");
    expect(memo.rows[0]).toEqual({ memo: payout.muxId.toString() });
  });

  it("treats a memo id that names no payout as a plain payment", async () => {
    const { payout } = await newPayout();
    expect(await applyPayment(db, "c", payment(payout, 5n, { muxId: null, memoId: 987_654n }))).toBeNull();
  });

  it("arms a payout for one wallet, one waiting payout per wallet", async () => {
    const a = await newPayout("x-a");
    const b = await newPayout("x-b");
    const other = Keypair.random().publicKey();
    expect(await armPayout(db, a.payout.id, payer, now)).toMatchObject({ kind: "armed", payout: { expectedPayer: payer } });
    expect(await armPayout(db, a.payout.id, payer, now)).toMatchObject({ kind: "armed" }); // idempotent
    expect(await armPayout(db, a.payout.id, other, now)).toEqual({ kind: "other_payer" });
    expect(await armPayout(db, b.payout.id, payer, now)).toEqual({ kind: "payer_busy" });
    expect(await armPayout(db, b.payout.id, payer, new Date(b.payout.fundsDeadline.getTime() + 1))).toEqual({ kind: "closed" });

    expect(await disarmPayout(db, a.payout.id)).toBe(true);
    expect(await armPayout(db, b.payout.id, payer, now)).toMatchObject({ kind: "armed" });
    await transition(db, b.payout.id, "awaiting_funds", "funded", { depositTx: "bb".repeat(32) });
    expect(await disarmPayout(db, b.payout.id)).toBe(false); // funded payouts keep their payer
    expect(await armPayout(db, a.payout.id, payer, now)).toMatchObject({ kind: "armed" }); // b no longer waits
  });

  it("matches a plain transfer only through an armed payer, and refunds it when it cannot fund", async () => {
    const { payout, total } = await newPayout("x-plain");
    const plain = (overrides: Partial<IncomingPayment> = {}) => payment(payout, total, { muxId: null, ...overrides });
    expect(await applyPayment(db, "c", plain())).toBeNull(); // not armed: an ordinary payment to the anchor

    await armPayout(db, payout.id, payer, now);
    expect(await applyPayment(db, "c", plain({ from: Keypair.random().publicKey() }))).toBeNull(); // someone else
    expect(await applyPayment(db, "c", plain({ amountUsdc: total - 1n }))).toMatchObject({ kind: "refund", payoutId: payout.id });
    expect(await applyPayment(db, "c", plain())).toEqual({ kind: "match", payoutId: payout.id });
    expect(await applyPayment(db, "c", plain())).toMatchObject({ kind: "refund", reason: "payout is funded" });
    expect((await getPayout(db, payout.id))?.status).toBe("funded");

    // Armed, never funded, then the transfer lands late: refunded, not kept.
    const late = await newPayout("x-late");
    await armPayout(db, late.payout.id, payer, now);
    const after = new Date(late.payout.fundsDeadline.getTime() + 1);
    expect(await applyPayment(db, "c", payment(late.payout, late.total, { muxId: null, receivedAt: after }))).toMatchObject({
      kind: "refund",
      payoutId: late.payout.id,
      reason: "arrived after the funds deadline",
    });
    const { rows } = await db.query("select count(*)::int as n from deposits where mux_id is null and disposition = 'refund_due'");
    expect(rows[0]).toEqual({ n: 3 });
  });

  it("matches a named transaction exactly, and frees the wallet to arm its next payout", async () => {
    const a = await newPayout("x-a");
    const b = await newPayout("x-b");
    const txA = "1a".repeat(32);
    const txB = "1b".repeat(32);
    await armPayout(db, a.payout.id, payer, now);
    expect(await nameTransaction(db, a.payout.id, Keypair.random().publicKey(), txA)).toBeNull(); // not armed for that wallet
    expect((await nameTransaction(db, a.payout.id, payer, txA))?.expectedTx).toBe(txA);
    expect(await nameTransaction(db, a.payout.id, payer, txB)).toBeNull(); // already names another
    // a's transfer is named, so the wallet may arm b before the watcher has seen a's.
    expect(await armPayout(db, b.payout.id, payer, now)).toMatchObject({ kind: "armed" });
    expect(await nameTransaction(db, b.payout.id, payer, txA)).toBeNull(); // a transaction funds one payout

    const plain = (p: PayoutRow, total: bigint, txHash: string) => payment(p, total, { muxId: null, txHash });
    // b's transfer lands first: the payer fallback finds b (waiting, unnamed), not a.
    expect(await applyPayment(db, "c", plain(b.payout, b.total, txB))).toEqual({ kind: "match", payoutId: b.payout.id });
    expect(await applyPayment(db, "c", plain(a.payout, a.total, txA))).toEqual({ kind: "match", payoutId: a.payout.id });

    // A payout that names its transaction refunds a different transfer from the same wallet.
    const c = await newPayout("x-c");
    await armPayout(db, c.payout.id, payer, now);
    await nameTransaction(db, c.payout.id, payer, "1c".repeat(32));
    expect(await applyPayment(db, "c", plain(c.payout, c.total, "2c".repeat(32)))).toMatchObject({
      kind: "refund",
      payoutId: c.payout.id,
      reason: "not the transaction this payout expects",
    });
  });

  it("only allows listed transitions, and only from the current status", async () => {
    const { payout } = await newPayout();
    await expect(transition(db, payout.id, "awaiting_funds", "paid")).rejects.toBeInstanceOf(TransitionError);
    await transition(db, payout.id, "awaiting_funds", "funded", { depositTx: "bb".repeat(32) });
    await expect(transition(db, payout.id, "awaiting_funds", "funded")).rejects.toThrow("no longer awaiting_funds");
    const settled = await transition(db, payout.id, "funded", "settled", { recordTx: "cc".repeat(32) });
    expect(settled.recordTx).toBe("cc".repeat(32));
  });
});

describe("decide", () => {
  const payout = {
    id: "po_1",
    status: "awaiting_funds",
    fundsDeadline: new Date("2026-12-15T10:05:00Z"),
  } as PayoutRow;
  const base: IncomingPayment = {
    operationId: "1",
    pagingToken: "1",
    txHash: "aa",
    from: "G",
    muxId: 1000n,
    memoId: null,
    amountUsdc: 100n,
    receivedAt: new Date("2026-12-15T10:05:00Z"),
  };

  it("accepts exactly the total at the deadline", () => {
    expect(decide(base, payout, 100n)).toEqual({ kind: "match", payoutId: "po_1" });
  });

  it("refunds everything else", () => {
    expect(decide(base, null, null).kind).toBe("refund");
    expect(decide({ ...base, amountUsdc: 99n }, payout, 100n).kind).toBe("refund");
    expect(decide({ ...base, receivedAt: new Date("2026-12-15T10:05:00.001Z") }, payout, 100n).kind).toBe("refund");
    expect(decide(base, { ...payout, status: "expired" }, 100n).kind).toBe("refund");
  });
});
