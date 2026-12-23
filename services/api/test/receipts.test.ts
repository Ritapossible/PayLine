import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Account, Keypair, MuxedAccount, scValToNative, xdr } from "@stellar/stellar-sdk";
import { CachedReceiptReader, decodeReceipt, payoutIdOf, type ChainReceipt, type ReceiptReader } from "../src/chain-receipts.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const i128 = (v: bigint) =>
  xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString((v >> 64n).toString()), lo: xdr.Uint64.fromString((v & 0xffffffffffffffffn).toString()) }));
const field = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(k), val: v });

/** A Receipt exactly as the contract returns it: a map with sorted symbol keys. */
function contractReceipt(o: { status: number; bankReference: string | null; refundTx: Buffer | null }): xdr.ScVal {
  return xdr.ScVal.scvMap([
    field("bank_ref", xdr.ScVal.scvBytes(Buffer.alloc(32, 7))),
    field("bank_reference", o.bankReference === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvString(o.bankReference)),
    field("executed_rate", i128(13_830_613_830n)),
    field("fee_usdc", i128(1_807_585n)),
    field("gap_bps", xdr.ScVal.scvI32(100)),
    field("gross_usdc", i128(363_324_439n)),
    field("ledger", xdr.ScVal.scvU32(812_345)),
    field("naira_leg_usdc", i128(361_516_854n)),
    field("ngn_out", i128(5_000_000n)),
    field("quote_id", xdr.ScVal.scvString("aq_1")),
    field("reference_date", xdr.ScVal.scvU32(20_261_214)),
    field("reference_rate", i128(13_970_317_000n)),
    field("refund_tx", o.refundTx === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvBytes(o.refundTx)),
    field("source", xdr.ScVal.scvVec([sym("Payout"), xdr.ScVal.scvU64(xdr.Uint64.fromString("1001"))])),
    field("status", xdr.ScVal.scvU32(o.status)),
    field("usdc_leg", i128(0n)),
    field("usdc_wallet", xdr.ScVal.scvVoid()),
  ]);
}

describe("reading receipts from the contract", () => {
  it("decodes the contract's Receipt", () => {
    const paid = decodeReceipt(scValToNative(contractReceipt({ status: 1, bankReference: "API-TRANSFER-1", refundTx: null })));
    expect(paid).toEqual({
      grossUsdc: 363_324_439n,
      usdcLeg: 0n,
      nairaLegUsdc: 361_516_854n,
      ngnOut: 5_000_000n,
      executedRate: 13_830_613_830n,
      referenceRate: 13_970_317_000n,
      referenceDate: 20_261_214,
      gapBps: 100,
      oracleRate: null,
      feeUsdc: 1_807_585n,
      quoteId: "aq_1",
      bankRef: "07".repeat(32),
      status: "paid",
      bankReference: "API-TRANSFER-1",
      refundTx: null,
      ledger: 812_345,
    });
    const refunded = decodeReceipt(scValToNative(contractReceipt({ status: 2, bankReference: null, refundTx: Buffer.alloc(32, 0xab) })));
    expect(refunded).toMatchObject({ status: "refunded", bankReference: null, refundTx: "ab".repeat(32) });
    expect(() => decodeReceipt(scValToNative(contractReceipt({ status: 9, bankReference: null, refundTx: null })))).toThrow(/unknown receipt status/);
    expect(() => decodeReceipt("nope")).toThrow(/not a struct/);
  });

  it("finds the on-chain payout id in the muxed deposit address", () => {
    const anchor = Keypair.random().publicKey();
    const muxed = new MuxedAccount(new Account(anchor, "0"), "18446744073709551615").accountId();
    expect(payoutIdOf(muxed)).toBe(18_446_744_073_709_551_615n);
    expect(payoutIdOf(anchor)).toBeNull();
    expect(payoutIdOf("not an address")).toBeNull();
  });

  it("caches final receipts for long and open ones briefly", async () => {
    let clock = 0;
    const answers = new Map<bigint, ChainReceipt | null>();
    let reads = 0;
    const inner: ReceiptReader = {
      payoutReceipt: (id) => {
        reads += 1;
        return Promise.resolve(answers.get(id) ?? null);
      },
      payrollReceipt: (runId, payeeId) => {
        reads += 1;
        return Promise.resolve(answers.get(runId * 1000n + BigInt(payeeId)) ?? null);
      },
    };
    const cached = new CachedReceiptReader(inner, () => clock);
    const base = decodeReceipt(scValToNative(contractReceipt({ status: 0, bankReference: null, refundTx: null })));

    expect(await cached.payoutReceipt(1n)).toBeNull();
    answers.set(1n, base);
    expect(await cached.payoutReceipt(1n)).toBeNull();
    expect(reads).toBe(1);
    clock += CachedReceiptReader.OPEN_MS + 1;
    expect((await cached.payoutReceipt(1n))?.status).toBe("settled");
    expect(reads).toBe(2);

    answers.set(1n, { ...base, status: "paid", bankReference: "B-1" });
    clock += CachedReceiptReader.OPEN_MS + 1;
    expect((await cached.payoutReceipt(1n))?.status).toBe("paid");
    clock += CachedReceiptReader.OPEN_MS * 10;
    expect((await cached.payoutReceipt(1n))?.status).toBe("paid");
    expect(reads).toBe(3);

    // A payroll leg is cached under its own key, never mixed up with a payout of the same number.
    answers.set(1_002n, { ...base, status: "paid", bankReference: "B-2" });
    expect((await cached.payrollReceipt(1n, 2))?.bankReference).toBe("B-2");
    expect((await cached.payrollReceipt(1n, 2))?.bankReference).toBe("B-2");
    expect((await cached.payoutReceipt(1n))?.bankReference).toBe("B-1");
    expect(reads).toBe(4);
  });
});

interface ReceiptBody {
  payout_id: string;
  status: string;
  reference: string | null;
  bank: { account_number: string; account_name: string | null };
  on_chain: { state: string; contract_id: string; payout_id: string | null; call: string | null; receipt: Record<string, unknown> | null; mismatches: string[]; message?: string };
}

describe.skipIf(!url)("receipts with on-chain proof", () => {
  let h: Harness;
  let key: string;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.receipts.receipts.clear();
    h.receipts.failing = false;
    h.receipts.reads = 0;
    const user = await h.privyToken("did:privy:employer01");
    key = (await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(user), payload: { name: "server" } })).json<{ secret: string }>().secret;
  });

  /** A payout through the REST API, moved to paid at the fake anchor. Returns its ids and the chain receipt that matches it. */
  async function paidPayout(token = key) {
    const q = await h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(token), payload: { amount_ngn: "50000", bank_code: "058", account_number: "0123456789" } });
    const p = await h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(token), payload: { quote_id: q.json<{ id: string }>().id, reference: "inv-1" } });
    const payout = p.json<{ id: string; funding: { deposit_address: string } }>();
    const stored = await h.payouts.stored(payout.id);
    const quote = await h.payouts.getQuote(stored?.organizationId ?? "", q.json<{ id: string }>().id);
    const chainId = payoutIdOf(payout.funding.deposit_address) ?? -1n;
    const matching: ChainReceipt = {
      grossUsdc: quote.payUsdc,
      usdcLeg: 0n,
      nairaLegUsdc: quote.payUsdc,
      ngnOut: quote.amountKobo,
      executedRate: quote.executedRate,
      referenceRate: quote.referenceRate,
      referenceDate: Number(quote.referenceDate.replaceAll("-", "")),
      gapBps: quote.gapBps,
      oracleRate: quote.referenceRate,
      feeUsdc: quote.feeUsdc,
      quoteId: quote.anchorQuoteId,
      bankRef: null,
      status: "paid",
      bankReference: "API-TRANSFER-1",
      refundTx: null,
      ledger: 900,
    };
    return { id: payout.id, chainId, matching };
  }
  const read = (id: string, token = key) => h.app.inject({ method: "GET", url: `/v1/receipts/${id}`, headers: bearer(token) });
  const settle = (status = "paid") => {
    const anchorId = [...h.anchor.payouts.keys()][0] ?? "";
    h.anchor.move(anchorId, { status, deposit_tx: "d".repeat(64), receipt_tx: "e".repeat(64), bank_reference: "API-TRANSFER-1" });
  };

  it("needs a key or a session, and only shows the organization's own payouts", async () => {
    const { id } = await paidPayout();
    expect((await h.app.inject({ method: "GET", url: `/v1/receipts/${id}` })).statusCode).toBe(401);
    const other = await h.privyToken("did:privy:stranger01");
    expect((await read(id, other)).statusCode).toBe(404);
    expect((await read("po_unknown")).statusCode).toBe(404);
  });

  it("reads nothing on-chain before any USDC settles", async () => {
    const { id } = await paidPayout();
    const r = await read(id);
    expect(r.statusCode).toBe(200);
    expect(r.json<ReceiptBody>()).toMatchObject({ status: "awaiting_funds", on_chain: { state: "not_written", receipt: null } });
    expect(h.receipts.reads).toBe(0);
  });

  it("verifies the contract's receipt against our record", async () => {
    const { id, chainId, matching } = await paidPayout();
    settle();
    expect((await read(id)).json<ReceiptBody>().on_chain).toMatchObject({ state: "not_written", payout_id: chainId.toString() });

    h.receipts.receipts.set(chainId, matching);
    const body = (await read(id)).json<ReceiptBody>();
    expect(body.status).toBe("paid");
    expect(body.on_chain).toMatchObject({
      state: "verified",
      contract_id: expect.stringMatching(/^C/) as unknown,
      call: `receipt(Payout(${chainId.toString()}))`,
      mismatches: [],
      receipt: { amount_ngn: "50000.00", fee_usdc: "0.1807585", gap_bps: 100, status: "paid", bank_reference: "API-TRANSFER-1", ledger: 900 },
    });
    expect(body.on_chain.receipt?.["reference_date"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("names every field that disagrees with the contract", async () => {
    const { id, chainId, matching } = await paidPayout();
    settle();
    h.receipts.receipts.set(chainId, { ...matching, executedRate: matching.executedRate + 1n, feeUsdc: 0n, quoteId: "other" });
    expect((await read(id)).json<ReceiptBody>().on_chain).toMatchObject({ state: "mismatch", mismatches: ["fee_usdc", "executed_rate", "quote_id"] });
  });

  it("answers private_proofs_unavailable for a private proof until proofs are set up", async () => {
    const { id } = await paidPayout();
    const r = await h.app.inject({ method: "GET", url: `/v1/receipts/${id}/private-proof?rate_min=1&rate_max=2&max_gap_bps=1&max_fee_usdc=1&amount_ngn_min=1&amount_ngn_max=2`, headers: bearer(key) });
    expect(r.statusCode).toBe(503);
    expect(r.json<{ code: string }>().code).toBe("private_proofs_unavailable");
  });

  it("serves any payout's receipt publicly by id, only once the receipt is on-chain", async () => {
    const { id, chainId, matching } = await paidPayout();
    const pub = (pid: string) => h.app.inject({ method: "GET", url: `/v1/public/receipts/${pid}` });
    // No receipt yet (unfunded): the same 404 as an unknown id, so an unpaid payout reveals nothing.
    expect((await pub(id)).statusCode).toBe(404);
    expect((await pub("po_unknown")).json()).toMatchObject({ code: "not_found" });
    settle();
    await read(id); // the dashboard (or the worker) records the anchor's state
    h.receipts.receipts.set(chainId, matching);
    const r = await pub(id);
    expect(r.statusCode).toBe(200);
    // The same shape as the signed-in receipt, but a shared link names no one: the account
    // name is masked and the payer's own reference is left out.
    const signedIn = (await read(id)).json<ReceiptBody>();
    expect(signedIn.reference).not.toBeNull();
    expect(signedIn.bank.account_name).toBe("ADA OKAFOR");
    const strip = (b: ReceiptBody) => ({ ...b, reference: null, bank: { ...b.bank, account_name: null }, on_chain: { ...b.on_chain, checked_at: null } });
    expect(strip(r.json<ReceiptBody>())).toEqual(strip(signedIn));
    expect(r.json<ReceiptBody>()).toMatchObject({
      payout_id: id,
      status: "paid",
      reference: null,
      bank: { account_number: "******6789", account_name: "A** O*****" },
      on_chain: { state: "verified", mismatches: [] },
    });
  });

  it("reuses a public receipt for 30 seconds per id, but not an RPC outage", async () => {
    const { id, chainId, matching } = await paidPayout();
    settle();
    await read(id);
    const pub = () => h.app.inject({ method: "GET", url: `/v1/public/receipts/${id}` });
    // The RPC is down: answered, not kept.
    h.receipts.failing = true;
    expect((await pub()).json<ReceiptBody>().on_chain.state).toBe("unavailable");
    h.receipts.failing = false;
    h.receipts.receipts.set(chainId, matching);
    const reads = h.receipts.reads;
    const first = await pub();
    expect(first.json<ReceiptBody>().on_chain.state).toBe("verified");
    expect(h.receipts.reads).toBe(reads + 1);
    // Many opens of the same link: no new contract read, the same answer.
    h.receipts.receipts.set(chainId, { ...matching, feeUsdc: 0n });
    for (let i = 0; i < 5; i++) expect((await pub()).body).toBe(first.body);
    expect(h.receipts.reads).toBe(reads + 1);
  });

  it("still answers when the RPC is down", async () => {
    const { id } = await paidPayout();
    settle();
    h.receipts.failing = true;
    const r = await read(id);
    expect(r.statusCode).toBe(200);
    expect(r.json<ReceiptBody>()).toMatchObject({ status: "paid", on_chain: { state: "unavailable", receipt: null } });
  });

  it("gives x402 receipts the same proof", async () => {
    const agent = Keypair.random().publicKey();
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/x402/payouts",
      payload: { amount_ngn: "20000", bank_code: "058", account_number: "0123456789", reference: "r-1", refund_to: agent },
    });
    const payout = created.json<{ payout: { id: string; funding: { deposit_address: string } } }>().payout;
    const stored = await h.payouts.stored(payout.id);
    const quote = await h.payouts.getQuote(stored?.organizationId ?? "", (await h.payouts.getPayout(stored?.organizationId ?? "", payout.id)).quoteId);
    settle();
    h.receipts.receipts.set(payoutIdOf(payout.funding.deposit_address) ?? -1n, {
      grossUsdc: quote.payUsdc,
      usdcLeg: 0n,
      nairaLegUsdc: quote.payUsdc,
      ngnOut: quote.amountKobo,
      executedRate: quote.executedRate,
      referenceRate: quote.referenceRate,
      referenceDate: Number(quote.referenceDate.replaceAll("-", "")),
      gapBps: quote.gapBps,
      oracleRate: null,
      feeUsdc: quote.feeUsdc,
      quoteId: quote.anchorQuoteId,
      bankRef: null,
      status: "paid",
      bankReference: "API-TRANSFER-1",
      refundTx: null,
      ledger: 901,
    });
    // The public read asks the anchor at most every few seconds per payout: let that time pass.
    await h.db.query("update payouts set synced_at = now() - interval '1 minute' where id = $1", [payout.id]);
    const r = await h.app.inject({ method: "GET", url: `/v1/x402/payouts/${payout.id}/receipt` });
    expect(r.json<ReceiptBody>()).toMatchObject({ status: "paid", on_chain: { state: "verified", mismatches: [] } });
  });
});
