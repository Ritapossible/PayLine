import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, MuxedAccount, Account } from "@stellar/stellar-sdk";
import type { Bank, BankRail, ResolvedAccount, TransferResult } from "@payline/bank-rail";
import { parseNgn, parseUnits, type ReferenceRate } from "@payline/shared";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { applyPayment, decide, type IncomingPayment } from "../src/deposits.js";
import { QuoteError, QuoteService } from "../src/quotes.js";
import { TransitionError, getPayout, transition, type PayoutRow } from "../src/store.js";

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
