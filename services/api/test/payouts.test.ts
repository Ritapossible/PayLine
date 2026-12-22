import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { AnchorPayout } from "../src/anchor.js";
import { anchorReference, moveAllowed } from "../src/payouts.js";
import { csvField } from "../src/routes-payouts.js";
import { CONTRACT_ID, bearer, harness, truncate, url, type Harness } from "./helpers.js";
import { ABANDONED_AFTER_MS } from "../src/idempotency.js";

interface QuoteBody {
  id: string;
  amount_ngn: string;
  pay_usdc: string;
  fee_usdc: string;
  total_usdc: string;
  executed_rate: string;
  gap_bps: number;
  bank: { code: string; name: string; account_number: string; account_name: string };
}
interface PayoutBody {
  id: string;
  status: string;
  quote_id: string;
  reference: string;
  amount_ngn: string;
  total_usdc: string;
  funding: { mode: string; deposit_address: string; amount: string; funds_deadline: string };
  refund_to: string | null;
  stellar_tx: string | null;
  receipt: { contract_id: string; tx: string; url: string } | null;
  bank_reference: string | null;
  settlement: string;
  network: string;
}

describe.skipIf(!url)("banks, quotes and payouts", () => {
  let h: Harness;
  let user: string;
  let key: string;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.rail.down = false;
    user = await h.privyToken("did:privy:employer01");
    const created = await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(user), payload: { name: "server" } });
    key = created.json<{ secret: string }>().secret;
  });

  const quote = async (token = key, payload: Record<string, string> = {}) =>
    h.app.inject({
      method: "POST",
      url: "/v1/quotes",
      headers: bearer(token),
      payload: { amount_ngn: "50000", bank_code: "058", account_number: "0123456789", ...payload },
    });
  const payout = async (payload: Record<string, string>, token = key) => h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(token), payload });
  const newQuote = async () => (await quote()).json<QuoteBody>();

  describe("banks and name checks", () => {
    it("lists banks without a key", async () => {
      const res = await h.app.inject({ method: "GET", url: "/v1/banks" });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { code: string }[] }>().data.map((b) => b.code)).toEqual(["044", "058"]);
    });

    it("resolves an account name for a caller with a key", async () => {
      const res = await h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", headers: bearer(key), payload: { bank_code: "058", account_number: "0123456789" } });
      expect(res.json()).toMatchObject({ bank_name: "Guaranty Trust Bank", account_name: "ADA OKAFOR", network: "stellar:testnet" });
      const anonymous = await h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", payload: { bank_code: "058", account_number: "0123456789" } });
      expect(anonymous.statusCode).toBe(401);
    });

    it("says when the account or the bank is not there", async () => {
      const missing = await h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", headers: bearer(key), payload: { bank_code: "058", account_number: "9999999999" } });
      expect(missing.statusCode).toBe(422);
      expect(missing.json()).toMatchObject({ code: "account_not_found" });
      const unknownBank = await h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", headers: bearer(key), payload: { bank_code: "999", account_number: "0123456789" } });
      expect(unknownBank.json()).toMatchObject({ code: "invalid_request" });
      const badShape = await h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", headers: bearer(key), payload: { bank_code: "058", account_number: "12345" } });
      expect(badShape.statusCode).toBe(400);
    });

    it("answers 503 when the bank provider is down", async () => {
      h.rail.down = true;
      const res = await h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", headers: bearer(key), payload: { bank_code: "058", account_number: "0123456789" } });
      // The bank list was cached by earlier tests in this file, so the name check itself is what fails.
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: "bank_unavailable" });
    });
  });

  describe("quotes", () => {
    it("returns a firm quote with the fee as its own line and the bank's account name", async () => {
      const res = await quote();
      expect(res.statusCode).toBe(201);
      const q = res.json<QuoteBody>();
      expect(q).toMatchObject({
        amount_ngn: "50000.00",
        total_usdc: "36.3324439",
        fee_usdc: "0.1807585",
        pay_usdc: "36.1516854",
        executed_rate: "1383.0613830",
        gap_bps: 100,
        bank: { code: "058", name: "Guaranty Trust Bank", account_number: "******6789", account_name: "ADA OKAFOR" },
      });
      expect(q.id).toMatch(/^qt_[0-9A-Z]{26}$/);
      const read = await h.app.inject({ method: "GET", url: `/v1/quotes/${q.id}`, headers: bearer(user) });
      expect(read.json<QuoteBody>().id).toBe(q.id);
    });

    it("honours Idempotency-Key on quotes: one quote per key, a different body refused", async () => {
      const withKey = (key: string, payload: Record<string, string> = {}, token = key_) =>
        h.app.inject({
          method: "POST",
          url: "/v1/quotes",
          headers: { ...bearer(token), "idempotency-key": key },
          payload: { amount_ngn: "50000", bank_code: "058", account_number: "0123456789", ...payload },
        });
      const key_ = key;
      const first = await withKey("quote-1");
      expect(first.statusCode).toBe(201);
      const again = await withKey("quote-1");
      expect(again.statusCode).toBe(201);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json<QuoteBody>().id).toBe(first.json<QuoteBody>().id);
      expect(h.anchor.calls.filter((c) => c === "POST /sep38/quote")).toHaveLength(1);
      // The same key with another body is refused; keys are per organization.
      const other = await withKey("quote-1", { amount_ngn: "20000" });
      expect(other.statusCode).toBe(409);
      expect(other.json()).toMatchObject({ code: "idempotency_conflict" });
      const stranger = await h.privyToken("did:privy:idem02");
      expect((await withKey("quote-1", {}, stranger)).headers["idempotent-replayed"]).toBeUndefined();
      // A request that failed keeps nothing: the same key works once the problem is fixed.
      const failed = await withKey("quote-2", { account_number: "0000000000" });
      expect(failed.statusCode).toBe(422);
      expect((await withKey("quote-2")).statusCode).toBe(201);
      // A repeat while the first is still running is refused rather than run twice.
      await h.db.query("insert into idempotency_keys (organization_id, key, route, request_hash) select organization_id, 'quote-3', 'POST /v1/quotes', $1 from api_keys limit 1", [
        Buffer.alloc(32),
      ]);
      expect((await withKey("quote-3")).json()).toMatchObject({ code: "idempotency_conflict" });
      expect((await withKey("x".repeat(256))).statusCode).toBe(400);
    });

    it("lets a repeat take over an Idempotency-Key whose first request died without an answer", async () => {
      const withKey = (k: string) =>
        h.app.inject({
          method: "POST",
          url: "/v1/quotes",
          headers: { ...bearer(key), "idempotency-key": k },
          payload: { amount_ngn: "50000", bank_code: "058", account_number: "0123456789" },
        });
      expect((await withKey("died-1")).statusCode).toBe(201);
      // As if the process had stopped mid-request: the row is claimed, with no answer.
      const orphan = (ageMs: number) =>
        h.db.query("update idempotency_keys set status_code = null, response = null, created_at = $2 where key = $1", ["died-1", new Date(Date.now() - ageMs)]);
      const quotes = () => h.anchor.calls.filter((c) => c === "POST /sep38/quote").length;

      // Still within the window: it may be running, so a repeat is refused.
      await orphan(ABANDONED_AFTER_MS - 30_000);
      const running = await withKey("died-1");
      expect(running.statusCode).toBe(409);
      expect(running.json<{ message: string }>().message).toMatch(/still running/);

      // Past it: the repeat runs in its place, once, and its answer is kept.
      await orphan(ABANDONED_AFTER_MS + 30_000);
      const before = quotes();
      const both = await Promise.all([withKey("died-1"), withKey("died-1")]);
      // One runs; the other is refused while it runs, or replays its answer if it came second.
      expect(quotes()).toBe(before + 1);
      const ran = both.filter((r) => r.statusCode === 201 && r.headers["idempotent-replayed"] === undefined);
      expect(ran).toHaveLength(1);
      const id = ran[0]?.json<QuoteBody>().id;
      for (const r of both) expect(r.statusCode === 409 || r.json<QuoteBody>().id === id).toBe(true);
      const replay = await withKey("died-1");
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      expect(replay.json<QuoteBody>().id).toBe(id);
    });

    it("keeps quotes to their organization", async () => {
      const q = await newQuote();
      const stranger = await h.privyToken("did:privy:stranger02");
      const res = await h.app.inject({ method: "GET", url: `/v1/quotes/${q.id}`, headers: bearer(stranger) });
      expect(res.statusCode).toBe(404);
    });

    it("maps the anchor's refusals to the API's codes", async () => {
      const notFound = await quote(key, { account_number: "5555555555" });
      expect(notFound.statusCode).toBe(422);
      expect(notFound.json()).toMatchObject({ code: "account_not_found" });
      const tooSmall = await quote(key, { amount_ngn: "1" });
      expect(tooSmall.statusCode).toBe(422);
      expect(tooSmall.json()).toMatchObject({ code: "invalid_amount", message: "the smallest payout is ₦100.00" });
      const badAmount = await quote(key, { amount_ngn: "50,000" });
      expect(badAmount.statusCode).toBe(400);
      h.anchor.failWith = { status: 503, code: "internal" };
      const down = await quote();
      expect(down.statusCode).toBe(503);
      expect(down.json()).toMatchObject({ code: "anchor_unavailable" });
    });
  });

  describe("payouts", () => {
    it("creates a deposit-mode payout with its own muxed address", async () => {
      const q = await newQuote();
      const refundTo = Keypair.random().publicKey();
      const res = await payout({ quote_id: q.id, reference: "invoice-2291", refund_to: refundTo });
      expect(res.statusCode).toBe(201);
      const p = res.json<PayoutBody>();
      expect(p).toMatchObject({
        status: "awaiting_funds",
        quote_id: q.id,
        reference: "invoice-2291",
        amount_ngn: "50000.00",
        total_usdc: "36.3324439",
        funding: { mode: "deposit", amount: "36.3324439" },
        refund_to: refundTo,
        receipt: null,
        settlement: "Live Stellar Testnet settlement · sandbox bank payout",
        network: "stellar:testnet",
      });
      expect(p.funding.deposit_address).toMatch(/^M/);
      // The anchor never sees the customer's reference, only one derived from it.
      const atAnchor = [...h.anchor.payouts.values()][0];
      expect(atAnchor?.reference).toMatch(/^pl:[0-9a-f]{40}$/);
    });

    it("is idempotent on reference, and refuses a reused reference for something else", async () => {
      const q = await newQuote();
      const first = await payout({ quote_id: q.id, reference: "run-1" });
      const again = await payout({ quote_id: q.id, reference: "run-1" }, user);
      expect(again.statusCode).toBe(200);
      expect(again.json<PayoutBody>().id).toBe(first.json<PayoutBody>().id);

      const other = await newQuote();
      const clash = await payout({ quote_id: other.id, reference: "run-1" });
      expect(clash.statusCode).toBe(409);
      expect(clash.json()).toMatchObject({ code: "reference_used" });
      const withRefund = await payout({ quote_id: q.id, reference: "run-1", refund_to: Keypair.random().publicKey() });
      expect(withRefund.json()).toMatchObject({ code: "reference_used" });
    });

    it("gives concurrent identical requests one payout", async () => {
      const q = await newQuote();
      const results = await Promise.all(Array.from({ length: 6 }, () => payout({ quote_id: q.id, reference: "same-time" })));
      const ids = new Set(results.map((r) => r.json<PayoutBody>().id));
      expect(ids.size).toBe(1);
      expect(h.anchor.payouts.size).toBe(1);
      const rows = await h.db.query("select count(*)::int as n from payouts");
      expect(rows.rows[0]).toEqual({ n: 1 });
    });

    it("recovers when the anchor created a payout but we did not record it", async () => {
      const q = await newQuote();
      await payout({ quote_id: q.id, reference: "crash-1" });
      // Simulate a crash between the anchor's answer and our insert.
      await h.db.query("delete from payouts");
      const retry = await payout({ quote_id: q.id, reference: "crash-1" });
      expect(retry.statusCode).toBe(201);
      expect(h.anchor.payouts.size).toBe(1);
      expect([...h.anchor.payouts.keys()][0]).toBe((await h.db.query<{ a: string }>("select anchor_payout_id as a from payouts")).rows[0]?.a);
    });

    it("refuses a used quote, an expired quote, another organization's quote, and bad input", async () => {
      const q = await newQuote();
      await payout({ quote_id: q.id, reference: "a-1" });
      const used = await payout({ quote_id: q.id, reference: "a-2" });
      expect(used.statusCode).toBe(409);
      expect(used.json()).toMatchObject({ code: "quote_used" });

      h.anchor.quoteTtlMs = -1000;
      const stale = await newQuote();
      const expired = await payout({ quote_id: stale.id, reference: "a-3" });
      expect(expired.statusCode).toBe(410);
      expect(expired.json()).toMatchObject({ code: "quote_expired" });
      h.anchor.quoteTtlMs = 300_000;

      const theirs = await newQuote();
      const stranger = await h.privyToken("did:privy:stranger03");
      expect((await payout({ quote_id: theirs.id, reference: "a-4" }, stranger)).statusCode).toBe(404);

      for (const bad of [
        { quote_id: theirs.id, reference: "has space" },
        { quote_id: theirs.id, reference: "ok", refund_to: "not-an-address" },
        { quote_id: theirs.id, reference: "ok", funding_mode: "balance" },
        { quote_id: theirs.id, reference: "ok", amount: "1" },
      ]) {
        expect((await payout(bad)).statusCode).toBe(400);
      }
    });

    it("follows the anchor through settle and paid, recording each event once", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "track-1" })).json<PayoutBody>();
      const anchorId = [...h.anchor.payouts.keys()][0] ?? "";
      const get = async () => (await h.app.inject({ method: "GET", url: `/v1/payouts/${p.id}`, headers: bearer(key) })).json<PayoutBody>();

      h.anchor.move(anchorId, { status: "settled", deposit_tx: "d".repeat(64), receipt_tx: "r".repeat(64) });
      const settled = await get();
      expect(settled).toMatchObject({ status: "settled", stellar_tx: "d".repeat(64) });
      expect(settled.receipt).toEqual({ contract_id: CONTRACT_ID, tx: "r".repeat(64), url: `https://stellar.expert/explorer/testnet/tx/${"r".repeat(64)}` });
      await get(); // no change, no new event

      h.anchor.move(anchorId, { status: "paid", bank_reference: "API-TRANSFER-1", transfer_id: "API-TRANSFER-1" });
      expect((await get()).bank_reference).toBe("API-TRANSFER-1");

      // A paid payout is final: no more calls to the anchor.
      const before = h.anchor.calls.length;
      await get();
      expect(h.anchor.calls.length).toBe(before);

      const events = await h.db.query<{ type: string }>("select type from events where payout_id = $1 order by seq", [p.id]);
      expect(events.rows.map((e) => e.type)).toEqual(["payout.settled", "payout.paid"]);
    });

    it("ignores a stale anchor read applied after a newer one: no step back, no second webhook", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "race-1" })).json<PayoutBody>();
      const stored = await h.payouts.stored(p.id);
      if (!stored) throw new Error("no payout");
      const read = (o: Partial<AnchorPayout>): AnchorPayout => ({
        id: stored.anchorPayoutId,
        status: "awaiting_funds",
        quoteId: "q",
        reference: "r",
        depositAddress: stored.depositAddress,
        fundsDeadline: stored.fundsDeadline,
        totalUsdc: stored.totalUsdc,
        refundTo: null,
        depositTx: null,
        receiptTx: null,
        refundTx: null,
        bankStatus: null,
        bankTransferId: null,
        bankReference: null,
        failure: null,
        updatedAt: null,
        ...o,
      });
      // A GET read the anchor while it was paying the bank; the worker then read it as paid, and wrote first.
      const older = read({ status: "paying_bank", depositTx: "d".repeat(64), receiptTx: "r".repeat(64), bankTransferId: "T-1" });
      const newer = read({ status: "paid", depositTx: "d".repeat(64), receiptTx: "r".repeat(64), bankTransferId: "T-1", bankReference: "API-TRANSFER-9" });
      expect((await h.payouts.apply(p.id, newer)).status).toBe("paid");
      const after = await h.payouts.apply(p.id, older);
      expect(after).toMatchObject({ status: "paid", bankReference: "API-TRANSFER-9", receiptTx: "r".repeat(64) });
      // And again from the top: an old read without the receipt must not clear it or send payout.settled twice.
      expect((await h.payouts.apply(p.id, read({ status: "awaiting_funds" }))).status).toBe("paid");
      expect((await h.payouts.apply(p.id, newer)).status).toBe("paid");
      const events = await h.db.query<{ type: string }>("select type from events where payout_id = $1 order by seq", [p.id]);
      expect(events.rows.map((e) => e.type)).toEqual(["payout.settled", "payout.paid"]);

      // Between non-final statuses too: settled read after paying_bank is ignored, and a lost receipt stays.
      const q = (await payout({ quote_id: (await newQuote()).id, reference: "race-2" })).json<PayoutBody>();
      const s2 = await h.payouts.stored(q.id);
      const r2 = (o: Partial<AnchorPayout>) => ({ ...read(o), id: s2?.anchorPayoutId ?? "" });
      await h.payouts.apply(q.id, r2({ status: "paying_bank", receiptTx: "s".repeat(64) }));
      expect(await h.payouts.apply(q.id, r2({ status: "settled", receiptTx: null }))).toMatchObject({ status: "paying_bank", receiptTx: "s".repeat(64) });
      const settledEvents = await h.db.query("select 1 from events where payout_id = $1 and type = 'payout.settled'", [q.id]);
      expect(settledEvents.rowCount).toBe(1);
    });

    it("ignores a read older than the last one applied, by the anchor's updated_at: no step back into needs_support", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "support-1" })).json<PayoutBody>();
      const stored = await h.payouts.stored(p.id);
      if (!stored) throw new Error("no payout");
      const read = (status: AnchorPayout["status"], at: string, o: Partial<AnchorPayout> = {}): AnchorPayout => ({
        id: stored.anchorPayoutId,
        status,
        quoteId: "q",
        reference: "r",
        depositAddress: stored.depositAddress,
        fundsDeadline: stored.fundsDeadline,
        totalUsdc: stored.totalUsdc,
        refundTo: null,
        depositTx: "d".repeat(64),
        receiptTx: "r".repeat(64),
        refundTx: null,
        bankStatus: null,
        bankTransferId: null,
        bankReference: null,
        failure: null,
        updatedAt: new Date(at),
        ...o,
      });
      // The payout stopped for a person; the operator sent it back to the bank step.
      expect((await h.payouts.apply(p.id, read("needs_support", "2026-12-21T10:00:00Z", { failure: "bank refused 5 times" }))).status).toBe("needs_support");
      expect((await h.payouts.apply(p.id, read("paying_bank", "2026-12-21T10:05:00Z"))).status).toBe("paying_bank");
      // A slow GET that read it before the retry lands last: its status could follow ours, but it is older.
      const late = await h.payouts.apply(p.id, read("needs_support", "2026-12-21T10:00:00Z", { failure: "bank refused 5 times" }));
      expect(late).toMatchObject({ status: "paying_bank", failure: null });
      // A newer read still applies, and a read without updated_at falls back to the status order.
      expect((await h.payouts.apply(p.id, read("needs_support", "2026-12-21T10:09:00Z", { failure: "bank refused again" }))).status).toBe("needs_support");
      expect((await h.payouts.apply(p.id, read("paying_bank", "2026-12-21T10:01:00Z", { updatedAt: null }))).status).toBe("paying_bank");
      const { rows } = await h.db.query<{ anchor_updated_at: Date }>("select anchor_updated_at from payouts where id = $1", [p.id]);
      expect(rows[0]?.anchor_updated_at.toISOString()).toBe("2026-12-21T10:09:00.000Z");
    });

    it("maps an anchor refusal on a payout read to the API's own error, not a 500", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "gone-1" })).json<PayoutBody>();
      h.anchor.failWith = { status: 404, code: "not_found" };
      const res = await h.app.inject({ method: "GET", url: `/v1/payouts/${p.id}`, headers: bearer(key) });
      h.anchor.failWith = null;
      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({ code: "upstream_error" });
    });

    it("answers with the last known state while the anchor is down", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "down-1" })).json<PayoutBody>();
      h.anchor.failWith = { status: 503, code: "internal" };
      const res = await h.app.inject({ method: "GET", url: `/v1/payouts/${p.id}`, headers: bearer(key) });
      expect(res.statusCode).toBe(200);
      expect(res.json<PayoutBody>().status).toBe("awaiting_funds");
    });

    it("sends payout.settled even when the anchor passed through settled between two reads", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "skip-1" })).json<PayoutBody>();
      const anchorId = [...h.anchor.payouts.keys()][0] ?? "";
      h.anchor.move(anchorId, { status: "refunded", deposit_tx: "d".repeat(64), receipt_tx: "r".repeat(64), refund_tx: "f".repeat(64) });
      await h.app.inject({ method: "GET", url: `/v1/payouts/${p.id}`, headers: bearer(key) });
      const events = await h.db.query<{ type: string }>("select type from events where payout_id = $1 order by seq", [p.id]);
      expect(events.rows.map((e) => e.type)).toEqual(["payout.settled", "payout.refunded"]);
    });

    it("syncs due payouts in the background and backs off failures", async () => {
      const p = (await payout({ quote_id: (await newQuote()).id, reference: "bg-1" })).json<PayoutBody>();
      const anchorId = [...h.anchor.payouts.keys()][0] ?? "";
      h.anchor.move(anchorId, { status: "refunded", refund_tx: "f".repeat(64), failure: "bank refused the transfer" });
      await h.db.query("update payouts set next_sync_at = now() - interval '1 second'");
      expect(await h.payouts.syncDue()).toBe(1);
      const row = await h.db.query<{ status: string; next_sync_at: Date | null }>("select status, next_sync_at from payouts where id = $1", [p.id]);
      expect(row.rows[0]).toEqual({ status: "refunded", next_sync_at: null });
      expect(await h.payouts.syncDue()).toBe(0);
    });

    it("signs in to the anchor again when its token stops working", async () => {
      await newQuote();
      h.anchor.revokeTokens();
      const res = await quote();
      expect(res.statusCode).toBe(201);
      // One fresh sign-in, and the refused quote request sent again once.
      expect(h.anchor.calls.filter((c) => c === "POST /auth")).toHaveLength(1);
      expect(h.anchor.calls.filter((c) => c === "POST /sep38/quote")).toHaveLength(3);
    });

    it("lists payouts newest first with a cursor and a status filter", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push((await payout({ quote_id: (await newQuote()).id, reference: `list-${i}` })).json<PayoutBody>().id);
      const first = await h.app.inject({ method: "GET", url: "/v1/payouts?limit=2", headers: bearer(key) });
      const page1 = first.json<{ data: PayoutBody[]; next_cursor: string }>();
      expect(page1.data.map((p) => p.id)).toEqual([ids[4], ids[3]]);
      const second = await h.app.inject({ method: "GET", url: `/v1/payouts?limit=2&cursor=${page1.next_cursor}`, headers: bearer(key) });
      expect(second.json<{ data: PayoutBody[] }>().data.map((p) => p.id)).toEqual([ids[2], ids[1]]);
      const last = await h.app.inject({ method: "GET", url: `/v1/payouts?limit=2&cursor=${ids[1]}`, headers: bearer(key) });
      expect(last.json()).toMatchObject({ next_cursor: null });
      const paid = await h.app.inject({ method: "GET", url: "/v1/payouts?status=paid", headers: bearer(key) });
      expect(paid.json<{ data: unknown[] }>().data).toEqual([]);
      expect((await h.app.inject({ method: "GET", url: "/v1/payouts?status=lost", headers: bearer(key) })).statusCode).toBe(400);
    });

    it("totals paid payouts over every page, in the database, for this organization only", async () => {
      const summary = async (token: string) => (await h.app.inject({ method: "GET", url: "/v1/payouts/summary", headers: bearer(token) })).json<{ paid: { count: number; amount_ngn: string } }>();
      const before = (await summary(key)).paid;
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await payout({ quote_id: (await newQuote()).id, reference: `sum-${i}` })).json<PayoutBody>().id);
      expect((await summary(key)).paid).toEqual(before);
      await h.db.query("update payouts set status = 'paid' where id = any($1)", [ids.slice(0, 2)]);
      const { rows } = await h.db.query<{ kobo: string }>("select sum(amount_kobo)::text as kobo from payouts where id = any($1)", [ids.slice(0, 2)]);
      const after = (await summary(key)).paid;
      expect(after.count).toBe(before.count + 2);
      expect(Math.round(Number(after.amount_ngn) * 100) - Math.round(Number(before.amount_ngn) * 100)).toBe(Number(rows[0]?.kobo));
      expect((await summary(await h.privyToken("did:privy:stranger01"))).paid).toEqual({ count: 0, amount_ngn: "0.00" });
      expect((await h.app.inject({ method: "GET", url: "/v1/payouts/summary" })).statusCode).toBe(401);
    });

    it("exports CSV for accountants, safe to open in a spreadsheet", async () => {
      await payout({ quote_id: (await newQuote()).id, reference: "-csv-1" });
      await payout({ quote_id: (await quote(key, { account_number: "0000000001" })).json<QuoteBody>().id, reference: "csv-2" });
      const res = await h.app.inject({ method: "GET", url: "/v1/payouts.csv", headers: bearer(key) });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/csv");
      const lines = res.body.trim().split("\r\n");
      expect(lines[0]).toBe(
        "payout_id,created_at,reference,status,amount_ngn,pay_usdc,fee_usdc,total_usdc,executed_rate,reference_rate,reference_date,gap_bps,bank_name,bank_code,account_number,account_name,deposit_tx,receipt_tx,refund_tx,bank_reference,network",
      );
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain(",'-csv-1,awaiting_funds,50000.00,36.1516854,0.1807585,36.3324439,");
      expect(lines[2]).toContain(`,"'=HYPERLINK(""x"")",`);
      const range = await h.app.inject({ method: "GET", url: "/v1/payouts.csv?from=2026-01-01&to=2025-01-01", headers: bearer(key) });
      expect(range.statusCode).toBe(400);
    });
  });
});

describe("helpers", () => {
  it("derives a stable anchor reference per organization", () => {
    expect(anchorReference("org_A", "inv-1")).toBe(anchorReference("org_A", "inv-1"));
    expect(anchorReference("org_A", "inv-1")).not.toBe(anchorReference("org_B", "inv-1"));
    expect(anchorReference("org_A", "inv-1")).toMatch(/^pl:[0-9a-f]{40}$/);
  });

  it("escapes CSV fields and defuses formulas", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField(null)).toBe("");
    expect(csvField(42)).toBe("42");
    expect(csvField('a,"b"')).toBe('"a,""b"""');
    expect(csvField("=1+1")).toBe("'=1+1");
    expect(csvField("@SUM(A1)")).toBe("'@SUM(A1)");
    // A negative gap (the payee got more than the CBN rate) stays a number.
    expect(csvField(-5)).toBe("-5");
    expect(csvField("-5")).toBe("'-5");
  });

  it("never moves a payout back, and never out of a final status", () => {
    expect(moveAllowed("awaiting_funds", "funded")).toBe(true);
    expect(moveAllowed("settled", "settled")).toBe(true);
    expect(moveAllowed("paying_bank", "refunding")).toBe(true);
    expect(moveAllowed("settled", "paid")).toBe(true);
    expect(moveAllowed("paying_bank", "settled")).toBe(false);
    expect(moveAllowed("refunding", "paying_bank")).toBe(false);
    expect(moveAllowed("paid", "paying_bank")).toBe(false);
    expect(moveAllowed("paid", "refunded")).toBe(false);
    expect(moveAllowed("expired", "funded")).toBe(false);
    expect(moveAllowed("paid", "paid")).toBe(true);
    // The anchor's operator can send a payout on from needs_support, never back to waiting for funds.
    expect(moveAllowed("paying_bank", "needs_support")).toBe(true);
    expect(moveAllowed("needs_support", "paying_bank")).toBe(true);
    expect(moveAllowed("needs_support", "refunding")).toBe(true);
    expect(moveAllowed("needs_support", "awaiting_funds")).toBe(false);
  });
});
