import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Horizon, Keypair, Networks, NotFoundError, TransactionBuilder } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { BankRailError, type Bank, type BankRail, type ResolvedAccount, type TransferResult } from "@payline/bank-rail";
import { parseUnits, type ReferenceRate } from "@payline/shared";
import { Sep10 } from "@payline/stellar";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { applyPayment } from "../src/deposits.js";
import { claimChallenge } from "../src/http/challenges.js";
import { buildServer } from "../src/http/server.js";
import { RateLimiter } from "../src/http/limits.js";
import { QuoteService } from "../src/quotes.js";
import { CustomerService } from "../src/sep/customers.js";
import { SepTransactions, sepStatus, type SepTransactionRow } from "../src/sep/transactions.js";
import type { PayoutRow } from "../src/store.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = `stellar:USDC:${USDC_ISSUER}`;
const BASE = "http://anchor.test";
const signingKey = Keypair.random();
const anchor = Keypair.random().publicKey();
const wallet = Keypair.random();
const other = Keypair.random();

/** Knows one account per bank; any other number is "not found", as a real bank says. */
class FixedRail implements BankRail {
  readonly provider = "fixed";
  readonly canQueryStatus = false;
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([
      { code: "058", name: "GTBank" },
      { code: "044", name: "Access Bank" },
    ]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    if (accountNumber !== "0123456789") return Promise.reject(new BankRailError("invalid_request", "account not found", { provider: "fixed" }));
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

const horizon = { loadAccount: () => Promise.reject(new NotFoundError("not found", {})) } as unknown as Horizon.Server;

describe.skipIf(!url)("SEP-6, SEP-12, SEP-24 and SEP-31", () => {
  let db: Db;
  let app: FastifyInstance;
  let transactions: SepTransactions;
  let quoteService: QuoteService;
  let serverOptions: Parameters<typeof buildServer>[0];

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
    const rail = new FixedRail();
    const quotes = new QuoteService({
      db,
      rail,
      referenceRate: () => Promise.resolve(rate),
      bankRefSecret: "k".repeat(32),
      anchorAccount: anchor,
      spreadBps: 100,
      feeBps: 50,
      quoteTtlSeconds: 300,
    });
    quoteService = quotes;
    const customers = new CustomerService({ db, rail, bankName: async (code) => (await quotes.bank(code)).name });
    transactions = new SepTransactions({ db, quotes, customers });
    const sep10 = new Sep10({
      claim: claimChallenge(db),
      horizon,
      signingKey,
      jwtSecret: "j".repeat(32),
      homeDomain: "anchor.test",
      webAuthDomain: "anchor.test",
      issuer: `${BASE}/auth`,
      networkPassphrase: Networks.TESTNET,
    });
    serverOptions = {
      db,
      quotes,
      sep10,
      referenceRate: () => Promise.resolve(rate),
      usdcIssuer: USDC_ISSUER,
      signingKey: signingKey.publicKey(),
      anchorAccount: anchor,
      networkPassphrase: Networks.TESTNET,
      baseUrl: BASE,
      spreadBps: 100,
      feeBps: 50,
      sep: { customers, transactions },
      // These tests make many lookups from one address; the limits have tests of their own below.
      limiter: new RateLimiter({ limits: { general_ip: 100_000, bank_ip: 100_000, bank_account: 100_000 } }),
      dailyNameChecks: 100_000,
    };
    app = buildServer(serverOptions);
  });
  afterAll(async () => {
    await app.close();
    await db.end();
  });
  beforeEach(async () => {
    await db.query(
      "truncate sep_transactions, sep38_quotes, sep12_customers, payroll_legs, bank_account_access, bank_accounts, deposits, payouts, quotes, sep10_challenges, name_check_counts restart identity cascade",
    );
  });

  async function login(who: Keypair): Promise<string> {
    const challenge = await app.inject({ method: "GET", url: `/auth?account=${who.publicKey()}` });
    const tx = TransactionBuilder.fromXDR(challenge.json<{ transaction: string }>().transaction, Networks.TESTNET);
    tx.sign(who);
    const res = await app.inject({ method: "POST", url: "/auth", payload: { transaction: tx.toXDR() } });
    expect(res.statusCode).toBe(200);
    return res.json<{ token: string }>().token;
  }
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function customer(token: string, type: string, fields: Record<string, string>) {
    const res = await app.inject({ method: "PUT", url: "/kyc/customer", headers: auth(token), payload: { type, ...fields } });
    expect(res.statusCode).toBe(202);
    return res.json<{ id: string }>().id;
  }
  const receiverFields = { first_name: "Ada", last_name: "Okafor", bank_number: "058", bank_account_number: "0123456789" };

  async function sep38Quote(token: string, context: "sep6" | "sep31", buy = "50000") {
    const res = await app.inject({
      method: "POST",
      url: "/sep38/quote",
      headers: auth(token),
      payload: { sell_asset: USDC, buy_asset: "iso4217:NGN", buy_amount: buy, context },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string; sell_amount: string; buy_amount: string }>();
  }

  /** Marks the payout behind a SEP transaction as funded by a memo-id payment, as the deposit watcher would. */
  async function payWithMemo(memo: string, amount: string) {
    const { rows } = await db.query("select * from payouts where mux_id = $1", [memo]);
    const payout = rows[0] as { id: string } | undefined;
    expect(payout).toBeDefined();
    const decision = await applyPayment(db, "c", {
      operationId: `op-${memo}`,
      pagingToken: "1",
      txHash: "cd".repeat(32),
      from: wallet.publicKey(),
      muxId: null,
      memoId: BigInt(memo),
      amountUsdc: parseUnits(amount, 7),
      receivedAt: new Date(),
    });
    expect(decision).toEqual({ kind: "match", payoutId: payout?.id });
  }

  it("lists every transfer server in stellar.toml", async () => {
    const res = await app.inject({ method: "GET", url: "/.well-known/stellar.toml" });
    for (const line of [`TRANSFER_SERVER="${BASE}/sep6"`, `TRANSFER_SERVER_SEP0024="${BASE}/sep24"`, `DIRECT_PAYMENT_SERVER="${BASE}/sep31"`, `KYC_SERVER="${BASE}/kyc"`]) {
      expect(res.body).toContain(line);
    }
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  describe("SEP-12", () => {
    it("asks for the fields a type needs, then accepts once the bank finds the account", async () => {
      const token = await login(wallet);
      const empty = await app.inject({ method: "GET", url: "/kyc/customer?type=sep31-receiver", headers: auth(token) });
      expect(empty.json()).toMatchObject({ status: "NEEDS_INFO", fields: { first_name: {}, bank_account_number: {} } });

      const id = await customer(token, "sep31-receiver", { first_name: "Ada", last_name: "Okafor" });
      const partial = await app.inject({ method: "GET", url: `/kyc/customer?id=${id}`, headers: auth(token) });
      expect(partial.json()).toMatchObject({ id, status: "NEEDS_INFO", fields: { bank_number: {} }, provided_fields: { first_name: { status: "ACCEPTED" } } });

      expect(await customer(token, "sep31-receiver", { bank_number: "058", bank_account_number: "0123456789" })).toBe(id);
      const done = await app.inject({ method: "GET", url: `/kyc/customer?id=${id}`, headers: auth(token) });
      expect(done.json()).toMatchObject({ id, status: "ACCEPTED", payline_bank: { account_name: "ADA OKAFOR", account_number: "******6789" } });
      expect(done.body).not.toContain("0123456789");
    });

    it("refuses a bank account the bank cannot find, and says which fields", async () => {
      const token = await login(wallet);
      const id = await customer(token, "sep6-withdraw", { ...receiverFields, bank_account_number: "0000000000" });
      const res = await app.inject({ method: "GET", url: `/kyc/customer?id=${id}`, headers: auth(token) });
      expect(res.json()).toMatchObject({ status: "NEEDS_INFO", provided_fields: { bank_account_number: { status: "REJECTED" }, first_name: { status: "ACCEPTED" } } });
    });

    it("rejects malformed values and keeps customers private to their account", async () => {
      const token = await login(wallet);
      const bad = await app.inject({ method: "PUT", url: "/kyc/customer", headers: auth(token), payload: { type: "sep31-receiver", bank_account_number: "12345" } });
      expect(bad.statusCode).toBe(400);
      const id = await customer(token, "sep31-receiver", receiverFields);
      const stranger = await login(other);
      expect((await app.inject({ method: "GET", url: `/kyc/customer?id=${id}`, headers: auth(stranger) })).statusCode).toBe(404);
      const mismatch = await app.inject({ method: "GET", url: `/kyc/customer?account=${wallet.publicKey()}`, headers: auth(stranger) });
      expect(mismatch.statusCode).toBe(403);
    });

    it("deletes only the caller's own data", async () => {
      const token = await login(wallet);
      await customer(token, "sep31-receiver", receiverFields);
      expect((await app.inject({ method: "DELETE", url: `/kyc/customer/${other.publicKey()}`, headers: auth(token) })).statusCode).toBe(403);
      expect((await app.inject({ method: "DELETE", url: `/kyc/customer/${wallet.publicKey()}`, headers: auth(token) })).statusCode).toBe(200);
      const after = await app.inject({ method: "GET", url: "/kyc/customer?type=sep31-receiver", headers: auth(token) });
      expect(after.json()).not.toHaveProperty("id");
    });

    it("accepts form-encoded bodies", async () => {
      const token = await login(wallet);
      const res = await app.inject({
        method: "PUT",
        url: "/kyc/customer",
        headers: { ...auth(token), "content-type": "application/x-www-form-urlencoded" },
        payload: "type=sep31-sender&first_name=Tunde&last_name=Bello",
      });
      expect(res.statusCode).toBe(202);
      const got = await app.inject({ method: "GET", url: `/kyc/customer?id=${res.json<{ id: string }>().id}`, headers: auth(token) });
      expect(got.json()).toMatchObject({ status: "ACCEPTED" });
    });
  });

  describe("SEP-38 without a bank account", () => {
    it("prices a fixed naira amount and binds to a bank only once", async () => {
      const token = await login(wallet);
      const quote = await sep38Quote(token, "sep6");
      expect(quote.id).toMatch(/^sq_/);
      expect(quote.buy_amount).toBe("50000.00");
      const again = await app.inject({ method: "GET", url: `/sep38/quote/${quote.id}`, headers: auth(token) });
      expect(again.json()).toMatchObject({ id: quote.id, sell_amount: quote.sell_amount });
      const stranger = await login(other);
      expect((await app.inject({ method: "GET", url: `/sep38/quote/${quote.id}`, headers: auth(stranger) })).statusCode).toBe(404);
    });

    it("refuses half of Payline's bank fields", async () => {
      const token = await login(wallet);
      const res = await app.inject({
        method: "POST",
        url: "/sep38/quote",
        headers: auth(token),
        payload: { sell_asset: USDC, buy_asset: "iso4217:NGN", buy_amount: "50000", context: "sep6", payline_bank_code: "058" },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("SEP-6 withdraw-exchange", () => {
    it("asks for customer information first", async () => {
      const token = await login(wallet);
      const quote = await sep38Quote(token, "sep6");
      const res = await app.inject({
        method: "GET",
        url: `/sep6/withdraw-exchange?source_asset=${USDC}&destination_asset=iso4217:NGN&amount=${quote.sell_amount}&quote_id=${quote.id}&type=bank_account`,
        headers: auth(token),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ type: "non_interactive_customer_info_needed" });
    });

    it("opens a payout for exactly the quoted USDC, paid with a memo id", async () => {
      const token = await login(wallet);
      await customer(token, "sep6-withdraw", receiverFields);
      const quote = await sep38Quote(token, "sep6");
      const path = (amount: string, id = quote.id) =>
        `/sep6/withdraw-exchange?source_asset=${USDC}&destination_asset=iso4217:NGN&amount=${amount}&quote_id=${id}&type=bank_account`;

      const wrong = await app.inject({ method: "GET", url: path("1.00"), headers: auth(token) });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json<{ error: string }>().error).toContain(quote.sell_amount);

      const res = await app.inject({ method: "GET", url: path(quote.sell_amount), headers: auth(token) });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ id: string; account_id: string; memo_type: string; memo: string }>();
      expect(body).toMatchObject({ account_id: anchor, memo_type: "id" });

      const reused = await app.inject({ method: "GET", url: path(quote.sell_amount), headers: auth(token) });
      expect(reused.statusCode).toBe(400);

      const tx = await app.inject({ method: "GET", url: `/sep6/transaction?id=${body.id}`, headers: auth(token) });
      expect(tx.json()).toMatchObject({
        transaction: {
          id: body.id,
          kind: "withdrawal-exchange",
          status: "pending_user_transfer_start",
          amount_in: quote.sell_amount,
          amount_in_asset: USDC,
          amount_out: "50000.00",
          amount_out_asset: "iso4217:NGN",
          quote_id: quote.id,
          withdraw_anchor_account: anchor,
          withdraw_memo: body.memo,
          to: "******6789",
          payline: { bank: { account_name: "ADA OKAFOR" } },
        },
      });

      await payWithMemo(body.memo, quote.sell_amount);
      const funded = await app.inject({ method: "GET", url: `/sep6/transaction?id=${body.id}`, headers: auth(token) });
      expect(funded.json()).toMatchObject({ transaction: { status: "pending_anchor", stellar_transaction_id: "cd".repeat(32) } });
      const byHash = await app.inject({ method: "GET", url: `/sep6/transaction?stellar_transaction_id=${"cd".repeat(32)}`, headers: auth(token) });
      expect(byHash.json()).toMatchObject({ transaction: { id: body.id } });
      const unknownHash = await app.inject({ method: "GET", url: `/sep6/transaction?stellar_transaction_id=${"ab".repeat(32)}`, headers: auth(token) });
      expect(unknownHash.statusCode).toBe(404);
      const unknownRef = await app.inject({ method: "GET", url: "/sep6/transaction?external_transaction_id=nope", headers: auth(token) });
      expect(unknownRef.statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/sep6/transaction", headers: auth(token) })).statusCode).toBe(400);

      const list = await app.inject({ method: "GET", url: "/sep6/transactions?asset_code=USDC", headers: auth(token) });
      expect(list.json<{ transactions: unknown[] }>().transactions).toHaveLength(1);
      const stranger = await login(other);
      expect((await app.inject({ method: "GET", url: `/sep6/transaction?id=${body.id}`, headers: auth(stranger) })).statusCode).toBe(404);
    });

    it("plain withdraw fixes a quote for the stated USDC and the customer's bank", async () => {
      const token = await login(wallet);
      const path = (extra: string) => `/sep6/withdraw?asset_code=USDC&type=bank_account${extra}`;
      const needsInfo = await app.inject({ method: "GET", url: path("&amount=40"), headers: auth(token) });
      expect(needsInfo.statusCode).toBe(403);
      await customer(token, "sep6-withdraw", receiverFields);

      expect((await app.inject({ method: "GET", url: path(`&amount=40&account=${other.publicKey()}`), headers: auth(token) })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=XLM&amount=40", headers: auth(token) })).statusCode).toBe(400);

      const res = await app.inject({ method: "GET", url: path("&amount=40"), headers: auth(token) });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ id: string; memo: string; min_amount: number; max_amount: number }>();
      expect(body).toMatchObject({ account_id: anchor, memo_type: "id", min_amount: 40, max_amount: 40 });

      const tx = await app.inject({ method: "GET", url: `/sep6/transaction?id=${body.id}`, headers: auth(token) });
      const t = tx.json<{ transaction: { kind: string; amount_in: string; amount_fee: string; amount_out: string; status: string } }>().transaction;
      expect(t).toMatchObject({ kind: "withdrawal", amount_in: "40.0000000", status: "pending_user_transfer_start", to: "******6789" });
      expect(Number(t.amount_fee)).toBeGreaterThan(0);
      expect(Number(t.amount_out)).toBeGreaterThan(0);

      await payWithMemo(body.memo, "40.0000000");
      const funded = await app.inject({ method: "GET", url: `/sep6/transaction?id=${body.id}`, headers: auth(token) });
      expect(funded.json()).toMatchObject({ transaction: { status: "pending_anchor" } });
      const withdrawals = await app.inject({ method: "GET", url: "/sep6/transactions?asset_code=USDC&kind=withdrawal", headers: auth(token) });
      expect(withdrawals.json<{ transactions: { id: string }[] }>().transactions.map((x) => x.id)).toEqual([body.id]);
    });

    it("lists transactions in a few queries, each exactly as it reads alone", async () => {
      const token = await login(wallet);
      await customer(token, "sep6-withdraw", receiverFields);
      const fixed = (await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC&amount=40", headers: auth(token) })).json<{ id: string }>();
      const open = (await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC", headers: auth(token) })).json<{ id: string; memo: string }>();
      const empty = (await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC", headers: auth(token) })).json<{ id: string }>();
      await applyPayment(db, "c", {
        operationId: "op-list",
        pagingToken: "1",
        txHash: "06".repeat(32),
        from: wallet.publicKey(),
        muxId: null,
        memoId: BigInt(open.memo),
        amountUsdc: parseUnits("40", 7),
        receivedAt: new Date(),
      });
      const spy = vi.spyOn(db, "query");
      const views = await transactions.list(wallet.publicKey(), "sep6");
      const queries = spy.mock.calls.length;
      spy.mockRestore();
      expect(queries).toBeLessThanOrEqual(4);
      expect(views.map((v) => v.tx.id).sort()).toEqual([fixed.id, open.id, empty.id].sort());
      const listed = (await app.inject({ method: "GET", url: "/sep6/transactions?asset_code=USDC", headers: auth(token) })).json<{ transactions: { id: string }[] }>().transactions;
      for (const t of listed) {
        const alone = (await app.inject({ method: "GET", url: `/sep6/transaction?id=${t.id}`, headers: auth(token) })).json<{ transaction: unknown }>().transaction;
        expect(t).toEqual(alone);
      }
    });

    it("withdraw accepts the customer's SEP-9 fields in the request and checks them like PUT /customer", async () => {
      const token = await login(wallet);
      const base = "/sep6/withdraw?asset_code=USDC&type=bank_account&amount=40";
      const partial = await app.inject({ method: "GET", url: `${base}&first_name=Ada&last_name=Okafor`, headers: auth(token) });
      expect(partial.statusCode).toBe(403);
      expect(partial.json()).toMatchObject({ type: "non_interactive_customer_info_needed" });
      expect((await app.inject({ method: "GET", url: `${base}&bank_account_number=12`, headers: auth(token) })).statusCode).toBe(400);
      // dest / dest_extra are the older SEP-6 names for the account number and bank code.
      const res = await app.inject({ method: "GET", url: `${base}&dest=0123456789&dest_extra=058`, headers: auth(token) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ account_id: anchor, memo_type: "id", min_amount: 40 });
      const kyc = await app.inject({ method: "GET", url: "/kyc/customer?type=sep6-withdraw", headers: auth(token) });
      expect(kyc.json()).toMatchObject({ status: "ACCEPTED" });
      const info = (await app.inject({ method: "GET", url: "/sep6/info" })).json<{ withdraw: { USDC: { types: { bank_account: { fields: Record<string, { optional?: boolean }> } } } } }>();
      expect(info.withdraw.USDC.types.bank_account.fields["bank_account_number"]).toMatchObject({ optional: true });
    });

    it("withdraw without an amount takes what arrives, then fixes the quote for exactly that", async () => {
      const token = await login(wallet);
      await customer(token, "sep6-withdraw", receiverFields);
      const res = await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC&type=bank_account", headers: auth(token) });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ id: string; memo: string; memo_type: string; account_id: string; min_amount: number; max_amount: number }>();
      expect(body).toMatchObject({ account_id: anchor, memo_type: "id" });
      expect(body.min_amount).toBeLessThan(body.max_amount);
      const read = async () => (await app.inject({ method: "GET", url: `/sep6/transaction?id=${body.id}`, headers: auth(token) })).json<{ transaction: Record<string, unknown> }>().transaction;
      expect(await read()).toMatchObject({ kind: "withdrawal", status: "pending_user_transfer_start", withdraw_anchor_account: anchor, withdraw_memo: body.memo });
      expect((await read())["amount_in"]).toBeUndefined();

      const pay = (op: string, amount: string, receivedAt = new Date()) =>
        applyPayment(db, "c", {
          operationId: op,
          pagingToken: "1",
          txHash: "ef".repeat(32),
          from: wallet.publicKey(),
          muxId: null,
          memoId: BigInt(body.memo),
          amountUsdc: parseUnits(amount, 7),
          receivedAt,
        });
      expect(await pay("op-open-1", "40")).toEqual({ kind: "open", sepTransactionId: body.id });
      expect(await read()).toMatchObject({ status: "pending_anchor", amount_in: "40.0000000", stellar_transaction_id: "ef".repeat(32) });
      expect(await pay("op-open-2", "40")).toMatchObject({ kind: "refund", reason: "this withdrawal has already received its payment" });

      await transactions.quoteOpenDeposits();
      await transactions.quoteOpenDeposits(); // idempotent
      const t = await read();
      expect(t).toMatchObject({ status: "pending_anchor", amount_in: "40.0000000", withdraw_memo: body.memo, to: "******6789" });
      expect(Number(t["amount_out"])).toBeGreaterThan(0);
      expect(Number(t["amount_fee"])).toBeGreaterThan(0);
      const { rows } = await db.query<{ status: string; deposit_tx: string; reference: string }>("select status, deposit_tx, reference from payouts where mux_id = $1", [body.memo]);
      expect(rows).toEqual([{ status: "funded", deposit_tx: "ef".repeat(32), reference: body.id }]);
      // The memo now names the payout, which already has its USDC.
      expect(await pay("op-open-3", "40")).toMatchObject({ kind: "refund", reason: "payout is funded" });
      const byHash = await app.inject({ method: "GET", url: `/sep6/transaction?stellar_transaction_id=${"ef".repeat(32)}`, headers: auth(token) });
      expect(byHash.json()).toMatchObject({ transaction: { id: body.id } });
    });

    it("returns a payment no quote can be made for, and a late one", async () => {
      const token = await login(wallet);
      await customer(token, "sep6-withdraw", receiverFields);
      const open = async () =>
        (await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC", headers: auth(token) })).json<{ id: string; memo: string }>();
      const tiny = await open();
      const decision = await applyPayment(db, "c", {
        operationId: "op-tiny",
        pagingToken: "1",
        txHash: "01".repeat(32),
        from: wallet.publicKey(),
        muxId: null,
        memoId: BigInt(tiny.memo),
        amountUsdc: 1n,
        receivedAt: new Date(),
      });
      expect(decision).toEqual({ kind: "open", sepTransactionId: tiny.id });
      await transactions.quoteOpenDeposits();
      const { rows } = await db.query<{ disposition: string; reason: string }>("select disposition, reason from deposits where operation_id = 'op-tiny'");
      expect(rows[0]?.disposition).toBe("refund_due");
      expect(rows[0]?.reason).toMatch(/^no quote for this amount/);
      const t = (await app.inject({ method: "GET", url: `/sep6/transaction?id=${tiny.id}`, headers: auth(token) })).json<{ transaction: Record<string, unknown> }>().transaction;
      expect(t["status"]).toBe("pending_anchor"); // until the refund is sent
      await db.query("update deposits set disposition = 'refunded', refund_tx = $1 where operation_id = 'op-tiny'", ["02".repeat(32)]);
      const refunded = (await app.inject({ method: "GET", url: `/sep6/transaction?id=${tiny.id}`, headers: auth(token) })).json<{ transaction: Record<string, unknown> }>().transaction;
      expect(refunded).toMatchObject({ status: "refunded", refunds: { amount_refunded: "0.0000001", payments: [{ id: "02".repeat(32), id_type: "stellar" }] } });

      const late = await open();
      const lateDecision = await applyPayment(db, "c", {
        operationId: "op-late",
        pagingToken: "1",
        txHash: "03".repeat(32),
        from: wallet.publicKey(),
        muxId: null,
        memoId: BigInt(late.memo),
        amountUsdc: parseUnits("40", 7),
        receivedAt: new Date(Date.now() + 2 * 86_400_000),
      });
      expect(lateDecision).toMatchObject({ kind: "refund", reason: "arrived after the withdrawal expired" });
    });

    it("returns a payment whose payout can no longer be funded instead of matching it", async () => {
      const token = await login(wallet);
      await customer(token, "sep6-withdraw", receiverFields);
      const open = (await app.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC", headers: auth(token) })).json<{ id: string; memo: string }>();
      await applyPayment(db, "c", {
        operationId: "op-stale",
        pagingToken: "1",
        txHash: "04".repeat(32),
        from: wallet.publicKey(),
        muxId: null,
        memoId: BigInt(open.memo),
        amountUsdc: parseUnits("40", 7),
        receivedAt: new Date(),
      });
      // An earlier tick made the payout, then the quote waited out an outage and the payout expired.
      const quote = await quoteService.createQuote({ sellUsdc: parseUnits("40", 7), bankCode: "058", accountNumber: "0123456789", account: wallet.publicKey() });
      const payout = await quoteService.createPayout({ quoteId: quote.id, reference: open.id, account: wallet.publicKey(), muxId: BigInt(open.memo) });
      await db.query("update payouts set status = 'expired' where id = $1", [payout.id]);
      await transactions.quoteOpenDeposits();
      const { rows } = await db.query<{ disposition: string; reason: string; payout_id: string | null }>("select disposition, reason, payout_id from deposits where operation_id = 'op-stale'");
      expect(rows[0]).toMatchObject({ disposition: "refund_due", payout_id: null });
      expect(rows[0]?.reason).toMatch(/payout for this withdrawal is expired/);
    });

    it("refuses a quote made for SEP-31", async () => {
      const token = await login(wallet);
      await customer(token, "sep6-withdraw", receiverFields);
      const quote = await sep38Quote(token, "sep31");
      const res = await app.inject({
        method: "GET",
        url: `/sep6/withdraw-exchange?source_asset=${USDC}&destination_asset=iso4217:NGN&amount=${quote.sell_amount}&quote_id=${quote.id}`,
        headers: auth(token),
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("SEP-31", () => {
    it("requires quotes and both customers", async () => {
      const info = await app.inject({ method: "GET", url: "/sep31/info" });
      expect(info.json()).toMatchObject({ receive: { USDC: { enabled: true, quotes_required: true } } });
      const token = await login(wallet);
      const quote = await sep38Quote(token, "sep31");
      const res = await app.inject({
        method: "POST",
        url: "/sep31/transactions",
        headers: auth(token),
        payload: { amount: quote.sell_amount, asset_code: "USDC", asset_issuer: USDC_ISSUER, quote_id: quote.id },
      });
      expect(res.json()).toEqual({ error: "customer_info_needed", type: "sep31-sender" });
    });

    it("receives USDC for a named receiver and reports the naira payout", async () => {
      const token = await login(wallet);
      const sender = await customer(token, "sep31-sender", { first_name: "Tunde", last_name: "Bello" });
      const receiver = await customer(token, "sep31-receiver", receiverFields);
      const quote = await sep38Quote(token, "sep31", "120000");
      const res = await app.inject({
        method: "POST",
        url: "/sep31/transactions",
        headers: auth(token),
        payload: { amount: quote.sell_amount, asset_code: "USDC", asset_issuer: USDC_ISSUER, destination_asset: "iso4217:NGN", quote_id: quote.id, sender_id: sender, receiver_id: receiver },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json<{ id: string; stellar_account_id: string; stellar_memo_type: string; stellar_memo: string }>();
      expect(body).toMatchObject({ stellar_account_id: anchor, stellar_memo_type: "id" });

      const tx = await app.inject({ method: "GET", url: `/sep31/transactions/${body.id}`, headers: auth(token) });
      expect(tx.json()).toMatchObject({
        transaction: { id: body.id, status: "pending_sender", amount_in: quote.sell_amount, amount_out: "120000.00", stellar_memo: body.stellar_memo },
      });
    });

    it("refuses a receiver of another account", async () => {
      const stranger = await login(other);
      const theirs = await customer(stranger, "sep31-receiver", receiverFields);
      const token = await login(wallet);
      const sender = await customer(token, "sep31-sender", { first_name: "Tunde", last_name: "Bello" });
      const quote = await sep38Quote(token, "sep31");
      const res = await app.inject({
        method: "POST",
        url: "/sep31/transactions",
        headers: auth(token),
        payload: { amount: quote.sell_amount, asset_code: "USDC", quote_id: quote.id, sender_id: sender, receiver_id: theirs },
      });
      expect(res.json()).toEqual({ error: "customer_info_needed", type: "sep31-receiver" });
    });
  });

  describe("bank lookup limits", () => {
    it("limits bank lookups per address across wallets", async () => {
      const limited = buildServer({ ...serverOptions, limiter: new RateLimiter({ limits: { bank_ip: 1 } }) });
      try {
        const tokenFor = async (who: Keypair) => {
          const challenge = await limited.inject({ method: "GET", url: `/auth?account=${who.publicKey()}` });
          const tx = TransactionBuilder.fromXDR(challenge.json<{ transaction: string }>().transaction, Networks.TESTNET);
          tx.sign(who);
          return (await limited.inject({ method: "POST", url: "/auth", payload: { transaction: tx.toXDR() } })).json<{ token: string }>().token;
        };
        const put = async (who: Keypair) =>
          limited.inject({ method: "PUT", url: "/kyc/customer", headers: auth(await tokenFor(who)), payload: { type: "sep6-withdraw", ...receiverFields } });
        expect((await put(wallet)).statusCode).toBe(202);
        const second = await put(other);
        expect(second.statusCode).toBe(429);
        expect(second.json()).toMatchObject({ code: "rate_limited" });
      } finally {
        await limited.close();
      }
    });

    it("caps the bank name checks one wallet can cause in a day, on every route that makes one", async () => {
      const capped = buildServer({ ...serverOptions, limiter: new RateLimiter(), dailyNameChecks: 2 });
      try {
        const challenge = await capped.inject({ method: "GET", url: `/auth?account=${other.publicKey()}` });
        const tx = TransactionBuilder.fromXDR(challenge.json<{ transaction: string }>().transaction, Networks.TESTNET);
        tx.sign(other);
        const token = (await capped.inject({ method: "POST", url: "/auth", payload: { transaction: tx.toXDR() } })).json<{ token: string }>().token;
        const put = () => capped.inject({ method: "PUT", url: "/kyc/customer", headers: auth(token), payload: { type: "sep6-withdraw", ...receiverFields } });
        expect((await put()).statusCode).toBe(202);
        // Names alone never reach the bank, so they are not counted.
        expect((await capped.inject({ method: "PUT", url: "/kyc/customer", headers: auth(token), payload: { type: "sep31-sender", first_name: "Tunde", last_name: "Bello" } })).statusCode).toBe(202);
        expect((await put()).statusCode).toBe(202);
        const third = await capped.inject({ method: "GET", url: "/sep6/withdraw?asset_code=USDC&amount=40", headers: auth(token) });
        expect(third.statusCode).toBe(429);
        expect(third.json()).toMatchObject({ code: "rate_limited", error: expect.stringMatching(/today's 2 bank account checks/) as unknown });
        const { rows } = await db.query("select count from name_check_counts where account = $1", [other.publicKey()]);
        expect(rows).toEqual([{ count: 3 }]);
      } finally {
        await capped.close();
      }
    });
  });

  describe("SEP-24 withdraw", () => {
    async function start(token: string) {
      const res = await app.inject({ method: "POST", url: "/sep24/transactions/withdraw/interactive", headers: auth(token), payload: { asset_code: "USDC" } });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ type: string; url: string; id: string }>();
      expect(body.type).toBe("interactive_customer_info_needed");
      const link = new URL(body.url);
      return { id: body.id, path: link.pathname, token: link.searchParams.get("token") ?? "" };
    }
    const form = (fields: Record<string, string>) => ({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(fields).toString(),
    });

    it("shows the bank's account name, then fixes the quote and waits for the wallet", async () => {
      const auth0 = await login(wallet);
      const { id, path, token } = await start(auth0);
      const incomplete = await app.inject({ method: "GET", url: `/sep24/transaction?id=${id}`, headers: auth(auth0) });
      // SEP-24 names the sending account on every withdrawal, even before the form is done.
      expect(incomplete.json()).toMatchObject({ transaction: { id, status: "incomplete", kind: "withdrawal", from: wallet.publicKey() } });

      const page = await app.inject({ method: "GET", url: `${path}?token=${token}` });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(page.body).toContain("GTBank");

      const check = await app.inject({ method: "POST", url: path, ...form({ token, step: "check", bank_code: "058", account_number: "0123456789", amount: "25,000" }) });
      expect(check.statusCode).toBe(200);
      expect(check.body).toContain("ADA OKAFOR");
      const still = await app.inject({ method: "GET", url: `/sep24/transaction?id=${id}`, headers: auth(auth0) });
      expect(still.json()).toMatchObject({ transaction: { status: "incomplete" } });

      const confirm = await app.inject({ method: "POST", url: path, ...form({ token, step: "confirm", bank_code: "058", account_number: "0123456789", amount: "25000.00" }) });
      expect(confirm.statusCode).toBe(200);
      expect(confirm.body).toContain("Return to your wallet");

      const ready = await app.inject({ method: "GET", url: `/sep24/transaction?id=${id}`, headers: auth(auth0) });
      const tx = ready.json<{ transaction: { status: string; amount_in: string; amount_out: string; withdraw_memo: string; withdraw_anchor_account: string } }>().transaction;
      expect(tx).toMatchObject({ status: "pending_user_transfer_start", amount_out: "25000.00", withdraw_anchor_account: anchor });

      await payWithMemo(tx.withdraw_memo, tx.amount_in);
      const paid = await app.inject({ method: "GET", url: `/sep24/transaction?id=${id}`, headers: auth(auth0) });
      expect(paid.json()).toMatchObject({ transaction: { status: "pending_anchor" } });

      const reused = await app.inject({ method: "POST", url: path, ...form({ token, step: "confirm", bank_code: "058", account_number: "0123456789", amount: "1000" }) });
      expect(reused.statusCode).toBe(410);
      const more = await app.inject({ method: "GET", url: `/transactions/${id}` });
      expect(more.statusCode).toBe(200);
      expect(more.body).toContain("******6789");
      expect(more.body).not.toContain("0123456789");
    });

    it("keeps the user on the form with a reason when something is wrong", async () => {
      const { path, token } = await start(await login(wallet));
      const notFound = await app.inject({ method: "POST", url: path, ...form({ token, step: "check", bank_code: "058", account_number: "0000000000", amount: "5000" }) });
      expect(notFound.statusCode).toBe(400);
      expect(notFound.body).toContain("could not find this account");
      const tooMuch = await app.inject({ method: "POST", url: path, ...form({ token, step: "check", bank_code: "058", account_number: "0123456789", amount: "9000000" }) });
      expect(tooMuch.statusCode).toBe(400);
      const script = await app.inject({ method: "POST", url: path, ...form({ token, step: "check", bank_code: "058", account_number: "<script>", amount: "5000" }) });
      expect(script.body).not.toContain("<script>");
    });

    it("refuses a wrong token and another account's transaction", async () => {
      const auth0 = await login(wallet);
      const { id, path } = await start(auth0);
      expect((await app.inject({ method: "GET", url: `${path}?token=wrong` })).statusCode).toBe(404);
      const stranger = await login(other);
      expect((await app.inject({ method: "GET", url: `/sep24/transaction?id=${id}`, headers: auth(stranger) })).statusCode).toBe(404);
    });

    it("refuses deposits", async () => {
      const token = await login(wallet);
      expect((await app.inject({ method: "POST", url: "/sep24/transactions/deposit/interactive", headers: auth(token), payload: { asset_code: "USDC" } })).statusCode).toBe(400);
    });
  });
});

describe("sepStatus", () => {
  const tx = (overrides: Partial<SepTransactionRow> = {}): SepTransactionRow => ({
    id: "tx_1",
    protocol: "sep24",
    kind: "withdrawal",
    account: "G",
    payoutId: null,
    customerId: null,
    senderId: null,
    sep38QuoteId: null,
    formTokenSha256: null,
    formExpiresAt: new Date("2026-12-21T10:30:00Z"),
    lang: null,
    closedReason: null,
    openMuxId: null,
    openDeadline: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
  const payout = (status: PayoutRow["status"]) => ({ status }) as PayoutRow;
  const now = new Date("2026-12-21T10:00:00Z");

  it("an open SEP-6 withdrawal waits for its payment, then expires", () => {
    const open = tx({ protocol: "sep6", formExpiresAt: null, openMuxId: 1000n, openDeadline: new Date("2026-12-21T11:00:00Z") });
    expect(sepStatus("sep6", { tx: open, payout: null, deposit: null }, now)).toBe("pending_user_transfer_start");
    expect(sepStatus("sep6", { tx: open, payout: null, deposit: null }, new Date("2026-12-21T12:00:00Z"))).toBe("expired");
    const deposit = { amountUsdc: 1n, txHash: "h", reason: null, refundTx: null };
    expect(sepStatus("sep6", { tx: open, payout: null, deposit: { ...deposit, disposition: "awaiting_quote" } }, now)).toBe("pending_anchor");
    expect(sepStatus("sep6", { tx: open, payout: null, deposit: { ...deposit, disposition: "refunded" } }, now)).toBe("refunded");
  });

  it("is incomplete until the form is done, and expired after the link lapses", () => {
    expect(sepStatus("sep24", { tx: tx(), payout: null }, now)).toBe("incomplete");
    expect(sepStatus("sep24", { tx: tx(), payout: null }, new Date("2026-12-21T11:00:00Z"))).toBe("expired");
  });

  it("follows the payout, and only a paid bank transfer is completed", () => {
    expect(sepStatus("sep6", { tx: tx(), payout: payout("awaiting_funds") }, now)).toBe("pending_user_transfer_start");
    expect(sepStatus("sep31", { tx: tx(), payout: payout("awaiting_funds") }, now)).toBe("pending_sender");
    expect(sepStatus("sep24", { tx: tx(), payout: payout("settled") }, now)).toBe("pending_anchor");
    expect(sepStatus("sep24", { tx: tx(), payout: payout("paying_bank") }, now)).toBe("pending_external");
    expect(sepStatus("sep24", { tx: tx(), payout: payout("paid") }, now)).toBe("completed");
    expect(sepStatus("sep24", { tx: tx(), payout: payout("refunded") }, now)).toBe("refunded");
    expect(sepStatus("sep24", { tx: tx(), payout: payout("needs_support") }, now)).toBe("error");
  });
});
