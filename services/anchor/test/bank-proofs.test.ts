import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, scValToNative, type Transaction, type xdr } from "@stellar/stellar-sdk";
import type { Bank, BankRail, ReclaimProof, ResolvedAccount, TransferResult } from "@payline/bank-rail";
import { parseNgn, parseUnits, type ReferenceRate } from "@payline/shared";
import { payoutSource } from "@payline/stellar";
import { BankProofSubmitter } from "../src/bank-proofs.js";
import { ChainBusy, SimulationRefused } from "../src/chain.js";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { QuoteService } from "../src/quotes.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];

// A real Reclaim proof of a Nomba sandbox transfer for Payout(900001), ₦1,500.
const REAL = JSON.parse(readFileSync(new URL("./fixtures/reclaim-nomba-accepted.json", import.meta.url), "utf8")) as ReclaimProof;
const PROOF_CONTRACT = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";

class FixedRail implements BankRail {
  readonly provider = "fixed";
  readonly canQueryStatus = false;
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    return Promise.resolve({ bankCode, accountNumber, accountName: "NOAH SOPHIA" });
  }
  sendTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
  getTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
}

/** Records prove_transfer calls; `refuse` makes the next simulation fail the way RPC reports it. */
class FakeChain {
  readonly calls: { subject: string; kind: string; contract: string; method: string; args: xdr.ScVal[] }[] = [];
  refuse: Error | null = null;
  #pending: Omit<(typeof this.calls)[number], "subject" | "kind"> | null = null;
  async once(subject: string, kind: string, prepare: () => Promise<Transaction>): Promise<string> {
    await prepare();
    if (!this.#pending) throw new Error("nothing prepared");
    this.calls.push({ subject, kind, ...this.#pending });
    return "cd".repeat(32);
  }
  prepareContractCall(_signer: Keypair, contract: string, method: string, args: xdr.ScVal[]): Promise<Transaction> {
    if (this.refuse) {
      const error = this.refuse;
      this.refuse = null;
      return Promise.reject(error);
    }
    this.#pending = { contract, method, args };
    return Promise.resolve({} as Transaction);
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

describe.skipIf(!url)("putting bank proofs on chain", () => {
  let db: Db;

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("truncate deposits, payouts, quotes, chain_ops, cursors restart identity cascade");
  });

  /** A payout that was sent through the attestor as Payout(900001) and came back with the real proof. */
  async function provedPayout(naira = "1500"): Promise<string> {
    const quotes = new QuoteService({
      db,
      rail: new FixedRail(),
      referenceRate: () => Promise.resolve(rate),
      bankRefSecret: "k".repeat(32),
      anchorAccount: Keypair.random().publicKey(),
      spreadBps: 100,
      feeBps: 50,
      quoteTtlSeconds: 300,
    });
    const quote = await quotes.createQuote({ amountKobo: parseNgn(naira), bankCode: "058", accountNumber: "0554772814" });
    const payout = await quotes.createPayout({ quoteId: quote.id, reference: "inv-1", refundTo: Keypair.random().publicKey() });
    await db.query("update payouts set mux_id = 900001, transfer_ref = 'pl-po-900001', bank_proof = $2 where id = $1", [payout.id, JSON.stringify(REAL)]);
    return payout.id;
  }

  const submitter = (chain: FakeChain) =>
    new BankProofSubmitter({ db, chain, contractId: PROOF_CONTRACT, submitter: Keypair.random() });
  const row = async (id: string) =>
    (await db.query<{ bank_proof_tx: string | null; bank_proof_error: string | null }>("select bank_proof_tx, bank_proof_error from payouts where id = $1", [id])).rows[0];

  it("sends the receipt's source and the attestor's claim to prove_transfer, once", async () => {
    const id = await provedPayout();
    const chain = new FakeChain();
    await submitter(chain).tick();
    expect(chain.calls).toHaveLength(1);
    const [call] = chain.calls;
    expect(call).toMatchObject({ subject: id, kind: "bank_proof", contract: PROOF_CONTRACT, method: "prove_transfer" });
    expect(call?.args[0]?.toXDR("base64")).toBe(payoutSource(900001n).toXDR("base64"));
    const claim = scValToNative(call?.args[1] as xdr.ScVal) as Record<string, unknown>;
    expect(claim["accepted"]).toEqual({ amount: "1500", status: "PENDING_BILLING", transfer_id: "API-TRANSFER-613BB-56fd9c42-e9ee-4593-99bd-65599cdd2731" });
    expect(claim["code"]).toBe("00");
    expect(await row(id)).toEqual({ bank_proof_tx: "cd".repeat(32), bank_proof_error: null });

    await submitter(chain).tick();
    expect(chain.calls).toHaveLength(1);
  });

  it("counts a proof the contract already holds as done", async () => {
    const id = await provedPayout();
    const chain = new FakeChain();
    chain.refuse = new SimulationRefused("HostError: Error(Contract, #7)");
    await submitter(chain).tick();
    expect(await row(id)).toEqual({ bank_proof_tx: "proved-earlier", bank_proof_error: null });
  });

  it("records a claim the contract refuses and does not try it again", async () => {
    const id = await provedPayout();
    const chain = new FakeChain();
    chain.refuse = new SimulationRefused("HostError: Error(Contract, #6)");
    await submitter(chain).tick();
    expect((await row(id))?.bank_proof_error).toMatch(/refused the claim \(contract error #6\)/);
    await submitter(chain).tick();
    expect(chain.calls).toHaveLength(0);
  });

  it("never submits a proof of another amount", async () => {
    const id = await provedPayout("1501");
    const chain = new FakeChain();
    await submitter(chain).tick();
    expect(chain.calls).toHaveLength(0);
    expect((await row(id))?.bank_proof_error).toMatch(/does not describe this transfer/);
  });

  it("waits for the next tick when the chain is busy", async () => {
    const id = await provedPayout();
    const chain = new FakeChain();
    chain.refuse = new ChainBusy("ledger 5 is not available from RPC yet");
    await submitter(chain).tick();
    expect(await row(id)).toEqual({ bank_proof_tx: null, bank_proof_error: null });
    await submitter(chain).tick();
    expect((await row(id))?.bank_proof_tx).toBe("cd".repeat(32));
  });
});
