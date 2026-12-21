import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { USDC_SAC, bearer, harness, truncate, url, type Harness } from "./helpers.js";

type Required402 = PaymentRequired & {
  quote: { id: string; amount_ngn: string; total_usdc: string; bank: { account_name: string } };
  payout: { id: string; status: string; funding: { deposit_address: string } };
};
interface PayoutBody {
  id: string;
  status: string;
  reference: string;
  refund_to: string;
  x402: { state: string; payer: string; transaction: string | null } | null;
}

describe.skipIf(!url)("x402 payouts for agents", () => {
  let h: Harness;
  let agent: string;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.facilitator.verifyResult = "valid";
    h.facilitator.settleResult = "success";
    h.facilitator.settled.length = 0;
    h.facilitator.verifyCalls = 0;
    agent = Keypair.random().publicKey();
  });

  const body = (o: Partial<Record<string, string>> = {}) => ({
    amount_ngn: "20000",
    bank_code: "058",
    account_number: "0123456789",
    reference: "agent-1",
    refund_to: agent,
    ...o,
  });
  const call = (payload: object, payment?: string) =>
    h.app.inject({ method: "POST", url: "/v1/x402/payouts", payload, headers: payment ? { "payment-signature": payment } : {} });
  /** What a client would send: the accepted requirement, signed (the fake facilitator trusts the payer field). */
  const sign = (accepted: PaymentRequirements, payer: string) => encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { transaction: "AAAA", payer } });

  async function required(payload = body()) {
    const res = await call(payload);
    expect(res.statusCode).toBe(402);
    return res.json<Required402>();
  }

  it("answers 402 with x402 requirements to the anchor's plain address and the account name masked", async () => {
    const res = await call(body());
    expect(res.statusCode).toBe(402);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const header = decodePaymentRequiredHeader(String(res.headers["payment-required"]));
    const b = res.json<Required402>();
    expect(header.accepts).toEqual(b.accepts);
    expect(b.x402Version).toBe(2);
    expect(b.accepts).toHaveLength(1);
    expect(b.accepts[0]).toMatchObject({
      scheme: "exact",
      network: "stellar:testnet",
      asset: USDC_SAC,
      amount: "363324439",
      // The facilitator compares the transfer's recipient with payTo, and token transfers report the base account.
      payTo: h.anchor.account,
      maxTimeoutSeconds: 120,
      extra: { areFeesSponsored: true },
    });
    expect(b.payout.funding.deposit_address).toMatch(/^M/);
    // An unpaid 402 is no free name lookup: the name is masked (the public name check is limited per IP).
    expect(b.quote).toMatchObject({ amount_ngn: "20000.00", total_usdc: "36.3324439", bank: { account_name: "A** O*****" } });
    expect(b.resource.description).toContain("A** O*****");
    expect(JSON.stringify(b)).not.toContain("OKAFOR");
    expect(String(res.headers["payment-required"])).not.toContain("OKAFOR");
    expect(b.resource.description).toContain("Live Stellar Testnet settlement · sandbox bank payout");
  });

  it("asks again for the same payout when the agent repeats the call", async () => {
    const first = await required();
    const second = await required();
    expect(second.payout.id).toBe(first.payout.id);
    expect(h.anchor.quotes.size).toBe(1);
  });

  it("settles a valid payment once and answers with the payout", async () => {
    const r = await required();
    const payer = Keypair.random().publicKey();
    const payment = sign(r.accepts[0] as PaymentRequirements, payer);
    const res = await call(body(), payment);
    expect(res.statusCode).toBe(200);
    const settlement = decodePaymentResponseHeader(String(res.headers["payment-response"]));
    expect(settlement).toMatchObject({ success: true, payer, network: "stellar:testnet" });
    expect(res.json<PayoutBody>()).toMatchObject({ id: r.payout.id, refund_to: agent, x402: { state: "settled", payer, transaction: settlement.transaction } });
    // The anchor was told the paying wallet before settlement, then the transaction.
    const atAnchor = [...h.anchor.payouts.values()][0];
    expect(atAnchor).toMatchObject({ expected_payer: payer, expected_tx: settlement.transaction });

    // Sending the same payment again never settles twice.
    const again = await call(body(), payment);
    expect(again.statusCode).toBe(200);
    expect(again.headers["payment-response"]).toBeUndefined();
    expect(h.facilitator.settled).toHaveLength(1);
  });

  it("settles once when the same payment arrives twice at the same time", async () => {
    const r = await required();
    const payment = sign(r.accepts[0] as PaymentRequirements, Keypair.random().publicKey());
    const results = await Promise.all([call(body(), payment), call(body(), payment), call(body(), payment)]);
    expect(results.map((x) => x.statusCode).sort()).toEqual([200, 202, 202]);
    expect(h.facilitator.settled).toHaveLength(1);
  });

  it("refuses a payment that does not match, without asking the facilitator", async () => {
    const r = await required();
    const accepted = { ...(r.accepts[0] as PaymentRequirements), amount: "1" };
    const res = await call(body(), sign(accepted, Keypair.random().publicKey()));
    expect(res.statusCode).toBe(402);
    expect(res.json<Required402>().error).toContain("does not match");
    expect(h.facilitator.verifyCalls).toBe(0);
    const garbage = await call(body(), "not-base64-json");
    expect(garbage.statusCode).toBe(402);
  });

  it("answers 402 again when the facilitator says the payment is invalid or settlement fails, and lets the agent retry", async () => {
    const r = await required();
    const payment = sign(r.accepts[0] as PaymentRequirements, Keypair.random().publicKey());
    h.facilitator.verifyResult = "invalid";
    const invalid = await call(body(), payment);
    expect(invalid.statusCode).toBe(402);
    expect(invalid.json<Required402>().error).toContain("invalid_exact_stellar_payload_wrong_amount");

    h.facilitator.verifyResult = "valid";
    h.facilitator.settleResult = "failure";
    const failed = await call(body(), payment);
    expect(failed.statusCode).toBe(402);
    expect(failed.json<Required402>().error).toContain("transaction_failed");

    expect([...h.anchor.payouts.values()][0]?.expected_payer).toBeNull(); // nothing moved, so the anchor expects no one

    h.facilitator.settleResult = "success";
    expect((await call(body(), payment)).statusCode).toBe(200);
  });

  it("turns away a second payout from a wallet whose earlier transfer is still unconfirmed", async () => {
    const payer = Keypair.random().publicKey();
    const first = await required(body({ reference: "first" }));
    h.facilitator.settleResult = "throw";
    expect((await call(body({ reference: "first" }), sign(first.accepts[0] as PaymentRequirements, payer))).statusCode).toBe(502);

    // The anchor would match an unnamed plain transfer from this wallet to the first payout, so a second waits.
    h.facilitator.settleResult = "success";
    const second = await required(body({ reference: "second", account_number: "0123456780" }));
    const busy = await call(body({ reference: "second", account_number: "0123456780" }), sign(second.accepts[0] as PaymentRequirements, payer));
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ code: "payer_busy" });
    expect(h.facilitator.settled).toHaveLength(0);
    const reserved = await h.db.query<{ reference: string }>("select reference from payouts where x402_state is not null");
    expect(reserved.rows).toEqual([{ reference: "first" }]); // the refused one holds no reservation

    // Another wallet can pay it.
    expect((await call(body({ reference: "second", account_number: "0123456780" }), sign(second.accepts[0] as PaymentRequirements, Keypair.random().publicKey()))).statusCode).toBe(200);
  });

  it("keeps counting a payment the facilitator never confirmed, and does not settle it again", async () => {
    const r = await required();
    const payment = sign(r.accepts[0] as PaymentRequirements, Keypair.random().publicKey());
    h.facilitator.settleResult = "throw";
    const lost = await call(body(), payment);
    expect(lost.statusCode).toBe(502);
    expect(lost.json()).toMatchObject({ code: "upstream_error" });
    // The facilitator's own error text is logged, not passed on.
    expect(lost.body).not.toContain("timed out");
    h.facilitator.settleResult = "success";
    const retry = await call(body(), payment);
    expect(retry.statusCode).toBe(202);
    expect(retry.json<PayoutBody>().x402?.state).toBe("unknown");
    expect(h.facilitator.settled).toHaveLength(0);

    // The deadline passes with no deposit: the anchor expires the payout, and the reservation stops counting.
    const stored = await h.db.query<{ id: string; anchor_payout_id: string }>("select id, anchor_payout_id from payouts where reference = 'agent-1'");
    const row = stored.rows[0];
    if (!row) throw new Error("payout not stored");
    h.anchor.move(row.anchor_payout_id, { status: "expired" });
    const payout = await h.payouts.stored(row.id);
    if (!payout) throw new Error("payout not stored");
    await h.payouts.sync(payout);
    const reserved = await h.db.query("select count(*)::int as n from payouts where x402_state is not null");
    expect(reserved.rows[0]).toEqual({ n: 0 });
    const again = await call(body(), payment);
    expect(again.statusCode).toBe(410);
    expect(again.json()).toMatchObject({ code: "quote_expired" });
  });

  it("keeps a confirmed payment counted when its payout expires", async () => {
    const r = await required();
    expect((await call(body(), sign(r.accepts[0] as PaymentRequirements, Keypair.random().publicKey()))).statusCode).toBe(200);
    const stored = await h.db.query<{ id: string; anchor_payout_id: string }>("select id, anchor_payout_id from payouts where reference = 'agent-1'");
    const row = stored.rows[0];
    if (!row) throw new Error("payout not stored");
    h.anchor.move(row.anchor_payout_id, { status: "expired" });
    const payout = await h.payouts.stored(row.id);
    if (!payout) throw new Error("payout not stored");
    await h.payouts.sync(payout);
    const reserved = await h.db.query("select count(*)::int as n from payouts where x402_state = 'settled'");
    expect(reserved.rows[0]).toEqual({ n: 1 });
  });

  describe("limits in code", () => {
    it("refuses a payout above the per-payment cap before any quote is made", async () => {
      const res = await call(body({ amount_ngn: "50000.01" }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ code: "over_payment_limit", message: "agents can pay at most ₦50000.00 per payout on testnet" });
      expect(h.anchor.quotes.size).toBe(0);
    });

    async function pay(o: Partial<Record<string, string>>, payer: string) {
      const r = await required(body(o));
      return call(body(o), sign(r.accepts[0] as PaymentRequirements, payer));
    }

    it("caps each paying wallet per 24 hours, checked before settling", async () => {
      const payer = Keypair.random().publicKey();
      expect((await pay({ amount_ngn: "50000", reference: "a" }, payer)).statusCode).toBe(200);
      expect((await pay({ amount_ngn: "50000", reference: "b", account_number: "0123456780" }, payer)).statusCode).toBe(200);
      // A new refund wallet and a new bank account, but the same paying wallet: refused before settlement.
      agent = Keypair.random().publicKey();
      const over = await pay({ amount_ngn: "100", reference: "c", account_number: "0123456781" }, payer);
      expect(over.statusCode).toBe(422);
      expect(over.json()).toMatchObject({ code: "over_daily_limit" });
      expect(h.facilitator.settled).toHaveLength(2);
      const reserved = await h.db.query("select count(*)::int as n from payouts where x402_state is not null");
      expect(reserved.rows[0]).toEqual({ n: 2 });
    });

    it("caps each bank account per 24 hours, whoever pays", async () => {
      expect((await pay({ amount_ngn: "50000", reference: "a" }, Keypair.random().publicKey())).statusCode).toBe(200);
      agent = Keypair.random().publicKey();
      expect((await pay({ amount_ngn: "50000", reference: "b" }, Keypair.random().publicKey())).statusCode).toBe(200);
      agent = Keypair.random().publicKey();
      const over = await call(body({ amount_ngn: "100", reference: "c" }));
      expect(over.statusCode).toBe(422);
      expect(over.json()).toMatchObject({ code: "over_daily_limit", message: "this bank account has reached the agent limit of ₦100000.00 per 24 hours on testnet" });
    });

    it("counts the verified paying wallet, not refund_to, so naming someone else's wallet uses up nothing of theirs", async () => {
      // An attacker pays from its own wallet up to its cap, naming the victim's wallet as refund_to.
      const victim = Keypair.random().publicKey();
      const attacker = Keypair.random().publicKey();
      agent = victim;
      expect((await pay({ amount_ngn: "50000", reference: "x1" }, attacker)).statusCode).toBe(200);
      expect((await pay({ amount_ngn: "50000", reference: "x2", account_number: "0123456780" }, attacker)).statusCode).toBe(200);
      // The victim, paying from its own wallet with its own refund_to, still has its whole allowance.
      expect((await pay({ amount_ngn: "50000", reference: "v1", account_number: "0123456781" }, victim)).statusCode).toBe(200);
    });

    it("leaves an unpaid 402 alone until its deadline, and follows it once a payment arms it", async () => {
      const r = await required(body({ reference: "slow-1" }));
      const row = async () =>
        (await h.db.query<{ next_sync_at: Date; funds_deadline: Date }>("select next_sync_at, funds_deadline from payouts where id = $1", [r.payout.id])).rows[0];
      const unpaid = await row();
      expect(unpaid?.next_sync_at.getTime()).toBeGreaterThan(unpaid?.funds_deadline.getTime() ?? Infinity);
      expect(await h.payouts.syncDue()).toBe(0);
      expect((await call(body({ reference: "slow-1" }), sign(r.accepts[0] as PaymentRequirements, Keypair.random().publicKey()))).statusCode).toBe(200);
      expect((await row())?.next_sync_at.getTime()).toBeLessThanOrEqual(Date.now());
      expect(await h.payouts.syncDue()).toBe(1);
    });

    it("holds the cap when payments race", async () => {
      // Three wallets pay the same bank account at once: the account's daily cap admits two.
      const prepared = [];
      for (const i of [0, 1, 2]) {
        agent = Keypair.random().publicKey();
        const o = { amount_ngn: "40000", reference: `race-${i}`, refund_to: agent };
        prepared.push({ o, r: await required(body(o)) });
      }
      const results = await Promise.all(prepared.map(({ o, r }) => call(body(o), sign(r.accepts[0] as PaymentRequirements, Keypair.random().publicKey()))));
      expect(results.map((x) => x.statusCode).sort()).toEqual([200, 200, 422]);
      expect(h.facilitator.settled).toHaveLength(2);
    });
  });

  it("refuses a reused reference for a different payout, and bad input", async () => {
    await required();
    const clash = await call(body({ amount_ngn: "30000" }));
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toMatchObject({ code: "reference_used" });
    for (const bad of [body({ refund_to: "MABC" }), body({ amount_ngn: "1,000" }), { ...body(), extra: "1" }]) {
      expect((await call(bad)).statusCode).toBe(400);
    }
  });

  it("lets anyone with the id read an x402 payout, and only x402 payouts", async () => {
    const r = await required();
    const read = await h.app.inject({ method: "GET", url: `/v1/x402/payouts/${r.payout.id}` });
    expect(read.statusCode).toBe(200);
    expect(read.json<PayoutBody>().reference).toBe("agent-1");

    const user = await h.privyToken("did:privy:keyholder1");
    const quote = await h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(user), payload: { amount_ngn: "1000", bank_code: "058", account_number: "0123456789" } });
    const own = await h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(user), payload: { quote_id: quote.json<{ id: string }>().id, reference: "k1" } });
    const hidden = await h.app.inject({ method: "GET", url: `/v1/x402/payouts/${own.json<{ id: string }>().id}` });
    expect(hidden.statusCode).toBe(404);
  });
});
