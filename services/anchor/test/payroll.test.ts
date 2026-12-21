import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Address, Asset, Keypair, StrKey, nativeToScVal, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { BankRailError, type Bank, type BankRail, type ResolvedAccount, type TransferRequest, type TransferResult } from "@payline/bank-rail";
import { bankRef, parseUnits, parseUsdc, type ReferenceRate } from "@payline/shared";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { retryLeg } from "../src/support.js";
import { SimulationRefused } from "../src/chain.js";
import { pricePayrollLeg } from "../src/pricing.js";
import { QuoteService } from "../src/quotes.js";
import { PayrollSettler, legsOfRun, registerPayrollLegs, type PayrollChain } from "../src/payroll.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];
const SECRET = "k".repeat(32);
const API = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const CONTRACT = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

const rate: ReferenceRate = {
  rate: parseUnits("1397.0317", 7),
  rateDate: "2026-12-14",
  rateDateNumber: 20261214,
  sourceUrl: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
  sourceSha256: "ab".repeat(32),
  fetchedAt: "2026-12-15T09:00:00Z",
};

class Rail implements BankRail {
  readonly provider = "test";
  readonly canQueryStatus = false;
  outcome: "succeed" | "refuse" | "pending" = "succeed";
  readonly sent: TransferRequest[] = [];
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    return Promise.resolve({ bankCode, accountNumber, accountName: "ADA OKAFOR" });
  }
  sendTransfer(request: TransferRequest): Promise<TransferResult> {
    this.sent.push(request);
    if (this.outcome === "refuse") return Promise.reject(new BankRailError("rejected", "account closed"));
    if (this.outcome === "pending") {
      return Promise.resolve({ provider: "test", reference: request.reference, providerId: `tr-${this.sent.length}`, state: "pending", providerStatus: "PENDING", amountKobo: request.amountKobo });
    }
    return Promise.resolve({ provider: "test", reference: request.reference, providerId: `tr-${this.sent.length}`, state: "succeeded", providerStatus: "SUCCESS", amountKobo: request.amountKobo });
  }
  getTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
}

interface FakeReceipt {
  usdcWallet: string;
  bankRef: Buffer;
  nairaLeg: bigint;
  ngnOut: bigint;
  quoteId: string;
  status: number;
  ledger: number;
}

/** Receipts "on-chain", a ledger clock, and a log of every operation the settler runs. */
class FakeChain implements PayrollChain {
  readonly receipts = new Map<string, FakeReceipt>();
  readonly ops: { subject: string; kind: string; call: string }[] = [];
  closeTime = new Date("2026-12-15T10:01:00Z");
  #last = "";
  once(subject: string, kind: string, prepare: () => Promise<Transaction>): Promise<string> {
    return prepare().then(() => {
      this.ops.push({ subject, kind, call: this.#last });
      return String(this.ops.length).padStart(64, "0");
    });
  }
  prepareContractCall(_signer: Keypair, contractId: string, method: string, args: xdr.ScVal[]): Promise<Transaction> {
    const to = method === "transfer" && args[1] ? Address.fromScVal(args[1]).toString() : "";
    this.#last = `${contractId === CONTRACT ? "registry" : "sac"}.${method}${to ? ` -> ${to}` : ""}`;
    return Promise.resolve({} as Transaction);
  }
  preparePayTo(_signer: Keypair, destination: string, _asset: Asset, amount: bigint): Promise<Transaction> {
    // As Chain.preparePayTo: a contract wallet takes a SAC transfer, a G account a classic payment.
    this.#last = StrKey.isValidContract(destination) ? `sac.transfer -> ${destination}` : `payment ${amount} -> ${destination}`;
    return Promise.resolve({} as Transaction);
  }
  read(_source: string, _contractId: string, _method: string, args: xdr.ScVal[]): Promise<xdr.ScVal | undefined> {
    const [, runId, payeeId] = (args[0] ? scValToNative(args[0]) : []) as [string, bigint, number];
    const key = `${runId}:${payeeId}`;
    const r = this.receipts.get(key);
    if (!r) return Promise.reject(new SimulationRefused("HostError: Error(Contract, #13)"));
    const e = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
    return Promise.resolve(
      xdr.ScVal.scvMap([
        e("bank_ref", xdr.ScVal.scvBytes(r.bankRef)),
        e("ledger", nativeToScVal(r.ledger, { type: "u32" })),
        e("naira_leg_usdc", nativeToScVal(r.nairaLeg, { type: "i128" })),
        e("ngn_out", nativeToScVal(r.ngnOut, { type: "i128" })),
        e("quote_id", xdr.ScVal.scvString(r.quoteId)),
        e("status", nativeToScVal(r.status, { type: "u32" })),
        e("usdc_wallet", Address.fromString(r.usdcWallet).toScVal()),
      ]),
    );
  }
  ledgerCloseTime(): Promise<Date> {
    return Promise.resolve(this.closeTime);
  }
}

describe("pricePayrollLeg", () => {
  it("sells the exact USDC leg, rounds naira down and charges no fee", () => {
    const price = pricePayrollLeg({ sellUsdc: parseUsdc("70"), referenceRate: rate.rate, spreadBps: 100 });
    expect(price.payUsdc).toBe(700_000_000n);
    expect(price.feeUsdc).toBe(0n);
    expect(price.totalUsdc).toBe(700_000_000n);
    // 1397.0317 * 0.99 = 1383.061383 per USD; 70 USD buys ₦96,814.29 (rounded down).
    expect(price.amountKobo).toBe(9_681_429n);
    expect(price.gapBps).toBe(100);
  });

  it("refuses legs under ₦100", () => {
    expect(() => pricePayrollLeg({ sellUsdc: parseUsdc("0.05"), referenceRate: rate.rate, spreadBps: 100 })).toThrow(/minimum/);
  });
});

describe.skipIf(!url)("payroll at the anchor", () => {
  let db: Db;
  let now = new Date("2026-12-15T10:00:00Z");
  const rail = new Rail();
  const service = () =>
    new QuoteService({
      db,
      rail,
      referenceRate: () => Promise.resolve(rate),
      bankRefSecret: SECRET,
      anchorAccount: Keypair.random().publicKey(),
      spreadBps: 100,
      feeBps: 50,
      quoteTtlSeconds: 300,
      now: () => now,
    });
  const ref = bankRef(SECRET, "058", "0123456789");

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
    rail.outcome = "succeed";
    rail.sent.length = 0;
    await db.query("truncate payroll_legs, bank_account_access, bank_accounts, deposits, payouts, quotes, chain_ops restart identity cascade");
  });

  it("registers a bank account under its HMAC ref, readable only by who registered it", async () => {
    const s = service();
    const account = await s.registerBankAccount({ bankCode: "058", accountNumber: "0123456789", account: API });
    expect(account.bankRef.equals(ref)).toBe(true);
    expect(account.accountName).toBe("ADA OKAFOR");
    expect(await s.registerBankAccount({ bankCode: "058", accountNumber: "0123456789", account: API })).toMatchObject({ bankCode: "058" });
    expect(await s.bankAccount(ref, API)).not.toBeNull();
    expect(await s.bankAccount(ref, STRANGER)).toBeNull();
    await expect(s.createPayrollQuote({ sellUsdc: parseUsdc("70"), bankRef: ref, account: STRANGER })).rejects.toMatchObject({ code: "unknown_bank_account" });
  });

  it("quotes a payroll leg with no fee, and the quote cannot become a deposit payout", async () => {
    const s = service();
    await s.registerBankAccount({ bankCode: "058", accountNumber: "0123456789", account: API });
    const quote = await s.createPayrollQuote({ sellUsdc: parseUsdc("70"), bankRef: ref, account: API });
    expect(quote).toMatchObject({ kind: "payroll", payUsdc: 700_000_000n, feeUsdc: 0n, amountKobo: 9_681_429n, feeBps: 0 });
    await expect(s.createPayout({ quoteId: quote.id, reference: "x", account: API })).rejects.toMatchObject({ code: "quote_not_found" });
  });

  async function quotedLeg(payeeId = 1, runId = 42n) {
    const s = service();
    await s.registerBankAccount({ bankCode: "058", accountNumber: "0123456789", account: API });
    const quote = await s.createPayrollQuote({ sellUsdc: parseUsdc("70"), bankRef: ref, account: API });
    const [leg] = await registerPayrollLegs(db, { runId, chunk: 0, account: API, legs: [{ payeeId, quoteId: quote.id }] });
    if (!leg) throw new Error("no leg");
    return { quote, leg };
  }

  it("registers legs idempotently, one leg per quote and per payee in a run", async () => {
    const { quote, leg } = await quotedLeg();
    const again = await registerPayrollLegs(db, { runId: 42n, chunk: 0, account: API, legs: [{ payeeId: 1, quoteId: quote.id }] });
    expect(again[0]?.id).toBe(leg.id);
    await expect(registerPayrollLegs(db, { runId: 43n, chunk: 0, account: API, legs: [{ payeeId: 1, quoteId: quote.id }] })).rejects.toMatchObject({ code: "quote_used" });
    await expect(registerPayrollLegs(db, { runId: 42n, chunk: 0, account: STRANGER, legs: [{ payeeId: 2, quoteId: quote.id }] })).rejects.toMatchObject({
      code: "quote_not_found",
    });
    expect(await legsOfRun(db, API, 42n)).toHaveLength(1);
    expect(await legsOfRun(db, STRANGER, 42n)).toHaveLength(0);
  });

  it("cannot be front-run: another account registering the same run and payee first blocks nothing", async () => {
    const s = service();
    // The stranger registers (run 42, payee 1) first, with a payroll quote of its own.
    await s.registerBankAccount({ bankCode: "058", accountNumber: "0123456789", account: STRANGER });
    const theirs = await s.createPayrollQuote({ sellUsdc: parseUsdc("70"), bankRef: ref, account: STRANGER });
    await registerPayrollLegs(db, { runId: 42n, chunk: 0, account: STRANGER, legs: [{ payeeId: 1, quoteId: theirs.id }] });
    const { leg } = await quotedLeg(); // the real leg still registers
    expect(leg).toMatchObject({ account: API, runId: 42n, payeeId: 1, status: "awaiting_receipt" });
    expect(await legsOfRun(db, API, 42n)).toHaveLength(1);
    expect(await legsOfRun(db, STRANGER, 42n)).toHaveLength(1);
  });

  function settler(chain: FakeChain, extra: { sandboxAssumePaidAfterMs?: number } = {}) {
    return new PayrollSettler({
      ...extra,
      db,
      chain,
      rail,
      contractId: CONTRACT,
      settler: Keypair.random(),
      anchor: Keypair.random(),
      usdc: USDC,
      senderName: "Payline",
      now: () => now,
    });
  }

  const wallet = Keypair.random().publicKey();
  const receiptFor = (quoteId: string, overrides: Partial<FakeReceipt> = {}): FakeReceipt => ({
    usdcWallet: wallet,
    bankRef: ref,
    nairaLeg: 700_000_000n,
    ngnOut: 9_681_429n,
    quoteId,
    status: 0,
    ledger: 1000,
    ...overrides,
  });

  it("pays the bank only after a matching receipt, then marks the receipt paid", async () => {
    const { quote } = await quotedLeg();
    const chain = new FakeChain();
    const s = settler(chain);
    await s.tick();
    expect((await legsOfRun(db, API, 42n))[0]?.status).toBe("awaiting_receipt");
    expect(rail.sent).toHaveLength(0);

    chain.receipts.set("42:1", receiptFor(quote.id));
    await s.tick();
    const [paid] = await legsOfRun(db, API, 42n);
    expect(paid).toMatchObject({ status: "paid", usdcWallet: wallet, bankReference: "tr-1", receiptLedger: 1000, transferRef: "pl-pr-42-1" });
    expect(rail.sent[0]).toMatchObject({ reference: "pl-pr-42-1", proofSource: { kind: "payroll", runId: 42n, payeeId: 1 }, amountKobo: 9_681_429n, accountNumber: "0123456789", accountName: "ADA OKAFOR" });
    expect(chain.ops.map((o) => o.call)).toEqual(["registry.mark_bank_paid"]);
  });

  it("waits on a pending transfer, and only the sandbox setting treats it as paid, marked as assumed", async () => {
    const { quote } = await quotedLeg();
    const chain = new FakeChain();
    chain.receipts.set("42:1", receiptFor(quote.id));
    rail.outcome = "pending";
    await settler(chain).tick();
    expect((await legsOfRun(db, API, 42n))[0]).toMatchObject({ status: "paying_bank", bankStatus: "PENDING", bankTransferId: "tr-1" });

    // Off by default: a pending transfer stays pending however long it waits.
    now = new Date(Date.now() + 3_600_000);
    await settler(chain).tick();
    expect((await legsOfRun(db, API, 42n))[0]?.status).toBe("paying_bank");

    // On, but not waited long enough yet.
    now = new Date(Date.now() + 60_000);
    await settler(chain, { sandboxAssumePaidAfterMs: 120_000 }).tick();
    expect((await legsOfRun(db, API, 42n))[0]?.status).toBe("paying_bank");

    now = new Date(Date.now() + 121_000);
    await settler(chain, { sandboxAssumePaidAfterMs: 120_000 }).tick();
    expect((await legsOfRun(db, API, 42n))[0]).toMatchObject({ status: "paid", bankStatus: "sandbox_assumed_paid", bankReference: "sandbox-assumed-tr-1" });
    expect(chain.ops.map((o) => o.call)).toEqual(["registry.mark_bank_paid"]);
    expect(rail.sent).toHaveLength(1);
  });

  it("stops for a person when the receipt does not match the quote", async () => {
    const { quote } = await quotedLeg();
    const chain = new FakeChain();
    chain.receipts.set("42:1", receiptFor(quote.id, { ngnOut: 10_000_000n }));
    await settler(chain).tick();
    const [leg] = await legsOfRun(db, API, 42n);
    expect(leg?.status).toBe("needs_support");
    expect(leg?.failure).toMatch(/promises 10000000 kobo/);
    expect(rail.sent).toHaveLength(0);
  });

  it("waits out RPC trouble on a leg, and an operator can send a stopped leg back", async () => {
    const { quote } = await quotedLeg();
    const chain = new FakeChain();
    chain.read = () => Promise.reject(Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } }));
    await settler(chain).tick();
    let [leg] = await legsOfRun(db, API, 42n);
    expect(leg).toMatchObject({ status: "awaiting_receipt", attempts: 1 });

    const fixed = new FakeChain();
    fixed.receipts.set("42:1", receiptFor(quote.id, { ngnOut: 10_000_000n }));
    await db.query("update payroll_legs set next_attempt_at = null");
    await settler(fixed).tick();
    [leg] = await legsOfRun(db, API, 42n);
    expect(leg).toMatchObject({ status: "needs_support", supportFrom: "awaiting_receipt" });
    const back = await retryLeg(db, leg?.id ?? "");
    expect(back.leg).toMatchObject({ status: "awaiting_receipt", attempts: 0, failure: null });
  });

  it("refuses a receipt written after its quote expired", async () => {
    const { quote } = await quotedLeg();
    const chain = new FakeChain();
    chain.closeTime = new Date("2026-12-15T10:07:00Z");
    chain.receipts.set("42:1", receiptFor(quote.id));
    await settler(chain).tick();
    expect((await legsOfRun(db, API, 42n))[0]).toMatchObject({ status: "needs_support", failure: expect.stringMatching(/after the quote expired/) as unknown });
  });

  it("refunds the payee's own wallet when the bank refuses, contract wallets by SAC transfer", async () => {
    const { quote } = await quotedLeg();
    const contractWallet = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    const chain = new FakeChain();
    chain.receipts.set("42:1", receiptFor(quote.id, { usdcWallet: contractWallet }));
    rail.outcome = "refuse";
    await settler(chain).tick();
    const [leg] = await legsOfRun(db, API, 42n);
    expect(leg?.status).toBe("refunded");
    expect(chain.ops.map((o) => o.call)).toEqual([`sac.transfer -> ${contractWallet}`, "registry.mark_refunded"]);
  });

  it("refunds a G wallet with a plain payment of the naira leg only", async () => {
    const { quote } = await quotedLeg();
    const chain = new FakeChain();
    chain.receipts.set("42:1", receiptFor(quote.id));
    rail.outcome = "refuse";
    await settler(chain).tick();
    expect(chain.ops[0]?.call).toBe(`payment 700000000 -> ${wallet}`);
  });

  it("gives up on a leg whose run never landed, without moving anything", async () => {
    await quotedLeg();
    const chain = new FakeChain();
    now = new Date("2026-12-15T10:21:00Z");
    await settler(chain).tick();
    expect((await legsOfRun(db, API, 42n))[0]?.status).toBe("abandoned");
    expect(chain.ops).toHaveLength(0);
  });
});
