import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { Bank, BankRail, ResolvedAccount, TransferResult } from "@payline/bank-rail";
import { parseNgn, parseUnits, type ReferenceRate } from "@payline/shared";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { QuoteService } from "../src/quotes.js";
import { purgeExpired } from "../src/retention.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];

class Rail implements BankRail {
  readonly provider = "fixed";
  readonly canQueryStatus = false;
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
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

describe.skipIf(!url)("retention", () => {
  let db: Db;
  const then = new Date("2026-10-01T10:00:00Z");
  const now = new Date("2026-12-21T10:00:00Z");
  const quotes = () =>
    new QuoteService({ db, rail: new Rail(), referenceRate: () => Promise.resolve(rate), bankRefSecret: "k".repeat(32), anchorAccount: Keypair.random().publicKey(), spreadBps: 100, feeBps: 50, quoteTtlSeconds: 300, now: () => then });

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("truncate sep_transactions, sep38_quotes, deposits, payouts, quotes, sep10_challenges, name_check_counts restart identity cascade");
  });

  it("deletes quotes and SEP records that expired unused, and keeps everything money moved through", async () => {
    const q = quotes();
    const unused = await q.createQuote({ amountKobo: parseNgn("500"), bankCode: "058", accountNumber: "0123456789" });
    const used = await q.createQuote({ amountKobo: parseNgn("600"), bankCode: "058", accountNumber: "0123456789" });
    await q.createPayout({ quoteId: used.id, reference: "kept" });
    const account = Keypair.random().publicKey();
    const sq = await q.createUnboundQuote({ amount: { buyKobo: parseNgn("700") }, account, context: "sep6" });
    await db.query(
      "insert into sep_transactions (id, protocol, kind, account, form_token_sha256, form_expires_at, created_at) values ('tx_01JFOLD00000000000000000A', 'sep24', 'withdrawal', $1, $2, $3, $3)",
      [account, Buffer.alloc(32), then],
    );
    await db.query("insert into sep10_challenges (tx_hash, account, expires_at) values ('h1', $1, $2)", [account, then]);
    await db.query("insert into name_check_counts (account, day, count) values ($1, '2026-10-01', 3)", [account]);

    expect(await purgeExpired(db, 0, now)).toEqual({ quotes: 0, sep38Quotes: 0, sepTransactions: 0, challenges: 1, nameChecks: 1 });
    expect(await purgeExpired(db, 30, now)).toEqual({ quotes: 1, sep38Quotes: 1, sepTransactions: 1, challenges: 0, nameChecks: 0 });
    const { rows } = await db.query<{ id: string }>("select id from quotes");
    expect(rows.map((r) => r.id)).toEqual([used.id]);
    expect((await db.query("select 1 from sep38_quotes where id = $1", [sq.id])).rows).toHaveLength(0);
    expect(unused.id).not.toBe(used.id);
    // Nothing newer than the cutoff goes.
    expect(await purgeExpired(db, 365, now)).toEqual({ quotes: 0, sep38Quotes: 0, sepTransactions: 0, challenges: 0, nameChecks: 0 });
  });
});
