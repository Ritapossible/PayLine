import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Asset, Keypair, type Transaction, type xdr } from "@stellar/stellar-sdk";
import type { Bank, BankRail, ResolvedAccount, TransferRequest, TransferResult } from "@payline/bank-rail";
import { parseUnits, type ReferenceRate } from "@payline/shared";
import type { NairaPrice } from "@payline/stellar";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { SimulationRefused, type Chain } from "../src/chain.js";
import { OracleCheck } from "../src/oracle-check.js";
import { QuoteService } from "../src/quotes.js";
import { RatePublisher } from "../src/rate-publisher.js";
import { Settler } from "../src/settler.js";
import { getPayout, transition } from "../src/store.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];

/** 1397.0317 NGN per USD, 7 decimals. */
const CBN = parseUnits("1397.0317", 7);
const bands = { maxReferenceDriftBps: 500, maxExecutedGapBps: 500 };

describe("the anchor's oracle check before a quote", () => {
  it("passes rates inside the bands, less a safety margin, and returns the oracle rate", async () => {
    const check = new OracleCheck({ bands, read: () => Promise.resolve({ rate: CBN }) });
    await expect(check.check(CBN, (CBN * 99n) / 100n)).resolves.toBe(CBN);
    // 4.6% is inside the contract's 5%, but not the anchor's 4.5%: it would be refused minutes later on chain.
    await expect(check.check((CBN * 1046n) / 1000n, CBN)).rejects.toMatchObject({ code: "rate_off_oracle" });
    await expect(check.check(CBN, (CBN * 954n) / 1000n)).rejects.toMatchObject({ code: "rate_off_oracle" });
    await expect(check.check(CBN, (CBN * 1046n) / 1000n)).rejects.toMatchObject({ code: "rate_off_oracle" });
  });

  it("refuses to quote when the oracle has no fresh price, and asks again next time", async () => {
    let calls = 0;
    let fail = true;
    const check = new OracleCheck({
      bands,
      read: () => {
        calls += 1;
        return fail ? Promise.reject(new SimulationRefused("HostError: Error(Contract, #25)")) : Promise.resolve({ rate: CBN });
      },
    });
    await expect(check.check(CBN, CBN)).rejects.toMatchObject({ code: "oracle_unavailable" });
    fail = false;
    await expect(check.check(CBN, CBN)).resolves.toBe(CBN);
    await check.check(CBN, CBN);
    expect(calls).toBe(2);
  });

  it("reuses one reading for a minute", async () => {
    let calls = 0;
    let now = 0;
    const check = new OracleCheck({ bands, now: () => now, read: () => Promise.resolve({ rate: CBN + BigInt(++calls) }) });
    await check.check(CBN, CBN);
    now = 59_000;
    await check.check(CBN, CBN);
    expect(calls).toBe(1);
    now = 61_000;
    await check.check(CBN, CBN);
    expect(calls).toBe(2);
  });

  it("will not run with a margin as wide as a band", () => {
    expect(() => new OracleCheck({ bands, marginBps: 500, read: () => Promise.resolve({ rate: CBN }) })).toThrow(/margin/);
  });
});

describe("publishing the naira price", () => {
  const price = (observedAt: number): NairaPrice => ({ usdPerNaira: 71_800_000_000n, nairaPerUsd: 13_927_576_601n, observedAt });

  it("publishes once per interval, only prices newer than the last, and survives a failed round", async () => {
    let now = 1_000_000_000;
    let observed = 999_000;
    let failFetch = false;
    const sent: { observedAt: number; nowSeconds: number }[] = [];
    const logs: string[] = [];
    const publisher = new RatePublisher({
      publisher: Keypair.random(),
      contractId: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP",
      intervalMs: 600_000,
      now: () => now,
      log: (m) => logs.push(m),
      fetchPrice: () => (failFetch ? Promise.reject(new Error("CoinGecko answered 429")) : Promise.resolve(price(observed))),
      publish: (p, nowSeconds) => {
        sent.push({ observedAt: p.observedAt, nowSeconds });
        return Promise.resolve("ab".repeat(32));
      },
    });
    await publisher.tick();
    expect(sent).toEqual([{ observedAt: 999_000, nowSeconds: 1_000_000 }]);
    now += 60_000;
    observed += 60;
    await publisher.tick();
    expect(sent).toHaveLength(1);

    now += 600_000;
    await publisher.tick();
    expect(sent).toHaveLength(2);
    // The market has not moved since: nothing to send.
    now += 600_000;
    await publisher.tick();
    expect(sent).toHaveLength(2);

    now += 600_000;
    failFetch = true;
    await publisher.tick();
    expect(sent).toHaveLength(2);
    expect(logs.at(-1)).toMatch(/not published: CoinGecko answered 429/);
  });
});

class Rail implements BankRail {
  readonly provider = "test";
  readonly canQueryStatus = false;
  readonly sent: TransferRequest[] = [];
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    return Promise.resolve({ bankCode, accountNumber, accountName: "ADA OKAFOR" });
  }
  sendTransfer(request: TransferRequest): Promise<TransferResult> {
    this.sent.push(request);
    return Promise.reject(new Error("no transfer should be sent"));
  }
  getTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
}

/** A chain whose registry refuses record_payout with a rate-guard error, and holds no receipts. */
class RefusingChain {
  readonly ops: string[] = [];
  #method = "";
  once(_subject: string, kind: string, prepare: () => Promise<Transaction>): Promise<string> {
    return prepare().then(() => {
      if (kind === "record_payout") throw new SimulationRefused("HostError: Error(Contract, #27)");
      this.ops.push(`${kind}:${this.#method}`);
      return "cd".repeat(32);
    });
  }
  prepareContractCall(_signer: Keypair, _contractId: string, method: string): Promise<Transaction> {
    this.#method = method;
    return Promise.resolve({} as Transaction);
  }
  preparePayment(_signer: Keypair, destination: string, _asset: Asset, amount: bigint): Promise<Transaction> {
    this.#method = `payment ${amount} -> ${destination}`;
    return Promise.resolve({} as Transaction);
  }
  read(): Promise<xdr.ScVal | undefined> {
    return Promise.reject(new SimulationRefused("HostError: Error(Contract, #13)"));
  }
}

describe.skipIf(!url)("quotes and payouts with the rate guard", () => {
  let db: Db;
  const rail = new Rail();
  const anchor = Keypair.random();
  const rate: ReferenceRate = {
    rate: CBN,
    rateDate: "2026-12-14",
    rateDateNumber: 20261214,
    sourceUrl: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
    sourceSha256: "ab".repeat(32),
    fetchedAt: "2026-12-15T09:00:00Z",
  };
  const service = (oracleRate: bigint | null) =>
    new QuoteService({
      db,
      rail,
      referenceRate: () => Promise.resolve(rate),
      bankRefSecret: "k".repeat(32),
      anchorAccount: anchor.publicKey(),
      spreadBps: 100,
      feeBps: 50,
      quoteTtlSeconds: 300,
      rateCheck: (reference, executed) =>
        new OracleCheck({ bands, read: () => (oracleRate === null ? Promise.reject(new Error("stale")) : Promise.resolve({ rate: oracleRate })) }).check(
          reference,
          executed,
        ),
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
    await db.query("truncate deposits, payouts, quotes, chain_ops restart identity cascade");
  });

  it("stores the oracle rate on each quote, and offers none the contract would refuse", async () => {
    const quote = await service(CBN).createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" });
    expect(quote.oracleRate).toBe(CBN);

    await expect(service((CBN * 90n) / 100n).createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" })).rejects.toMatchObject({
      code: "rate_off_oracle",
    });
    await expect(service(null).createUnboundQuote({ amount: { buyKobo: 5_000_000n }, account: Keypair.random().publicKey(), context: "sep31" })).rejects.toMatchObject({
      code: "oracle_unavailable",
    });
    const { rows } = await db.query("select count(*)::int as n from quotes");
    expect(rows[0]).toEqual({ n: 1 });
  });

  it("refunds a funded payout in full when the contract's rate guard refuses its receipt", async () => {
    const quotes = service(CBN);
    const quote = await quotes.createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" });
    const payout = await quotes.createPayout({ quoteId: quote.id, reference: "rate-guard-1" });
    const payer = Keypair.random().publicKey();
    await transition(db, payout.id, "awaiting_funds", "funded", { depositTx: "ef".repeat(32), depositFrom: payer });

    const chain = new RefusingChain();
    const settler = new Settler({
      db,
      chain: chain as unknown as Chain,
      rail,
      contractId: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP",
      settler: Keypair.random(),
      anchor,
      feesAccount: Keypair.random().publicKey(),
      usdc: new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
      senderName: "Payline",
    });
    await settler.tick();

    const after = await getPayout(db, payout.id);
    expect(after?.status).toBe("refunded");
    expect(after?.failure).toMatch(/rate guard refused the receipt \(contract error #27\)/);
    // Every unit back to the payer, no bank transfer, and no mark_refunded for a receipt that does not exist.
    expect(chain.ops).toEqual([`refund:payment ${quote.totalUsdc} -> ${payer}`]);
    expect(rail.sent).toHaveLength(0);
  });
});
