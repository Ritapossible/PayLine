import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { gapSentence } from "../src/bodies.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

describe("gapSentence", () => {
  it("says the CBN gap in plain words", () => {
    expect(gapSentence(80)).toBe("You received 0.8% fewer naira than the CBN rate");
    expect(gapSentence(123)).toBe("You received 1.23% fewer naira than the CBN rate");
    expect(gapSentence(100)).toBe("You received 1% fewer naira than the CBN rate");
    expect(gapSentence(-5)).toBe("You received 0.05% more naira than the CBN rate");
    expect(gapSentence(0)).toBe("You received exactly the CBN rate");
  });
});

describe.skipIf(!url)("keyless routes for agents", () => {
  let h: Harness;
  beforeAll(async () => {
    // The MCP server runs beside the API and forwards each agent's address; only it is believed.
    h = await harness({ limits: { resolve: 3, price: 2, x402: 1000, read: 1000, quote: 2, lookup: 2, name_ip: 1000, auth: 1000 }, trustProxy: ["127.0.0.1"] });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
  });

  // Each test uses its own caller address, so the per-IP windows do not leak between tests.
  let ip = 0;
  const from = () => `10.0.0.${++ip}`;

  it("checks an account name with no key, masking the number", async () => {
    const remoteAddress = from();
    const res = await h.app.inject({ method: "POST", url: "/v1/public/bank-accounts/resolve", remoteAddress, payload: { bank_code: "058", account_number: "0123456789" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ bank_code: "058", bank_name: "Guaranty Trust Bank", account_number: "******6789", account_name: "ADA OKAFOR", network: "stellar:testnet" });
    const missing = await h.app.inject({ method: "POST", url: "/v1/public/bank-accounts/resolve", remoteAddress, payload: { bank_code: "058", account_number: "0000000000" } });
    expect(missing.statusCode).toBe(422);
    expect(missing.json()).toMatchObject({ code: "account_not_found" });
  });

  it("limits name lookups per caller", async () => {
    const remoteAddress = from();
    const lookup = (addr = remoteAddress) =>
      h.app.inject({ method: "POST", url: "/v1/public/bank-accounts/resolve", remoteAddress: addr, payload: { bank_code: "058", account_number: "0123456789" } });
    for (let i = 0; i < 3; i++) expect((await lookup()).statusCode).toBe(200);
    const limited = await lookup();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: "rate_limited" });
    // Another caller is unaffected.
    expect((await lookup(from())).statusCode).toBe(200);
  });

  it("limits quotes and name checks per organization for callers with a key too", async () => {
    const keyFor = async (did: string) => {
      const user = await h.privyToken(did);
      const created = await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(user), payload: { name: "server" } });
      return created.json<{ secret: string }>().secret;
    };
    const first = await keyFor("did:privy:ratelimit01");
    const quote = (key: string) =>
      h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(key), payload: { amount_ngn: "1500", bank_code: "058", account_number: "0123456789" } });
    const resolve = (key: string) =>
      h.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", headers: bearer(key), payload: { bank_code: "058", account_number: "0123456789" } });
    for (let i = 0; i < 2; i++) expect((await quote(first)).statusCode).toBe(201);
    expect((await quote(first)).json()).toMatchObject({ code: "rate_limited" });
    for (let i = 0; i < 2; i++) expect((await resolve(first)).statusCode).toBe(200);
    expect((await resolve(first)).statusCode).toBe(429);
    // Another organization has its own allowance.
    expect((await quote(await keyFor("did:privy:ratelimit02"))).statusCode).toBe(201);
  });

  it("limits name checks per caller IP as well, so new sign-ins (new organizations) do not reset the count", async () => {
    const limited = await harness({ limits: { name_ip: 3 } });
    try {
      const keyFor = async (did: string) => {
        const user = await limited.privyToken(did);
        return (await limited.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(user), payload: { name: "k" } })).json<{ secret: string }>().secret;
      };
      const resolve = async (key: string, remoteAddress: string) =>
        (await limited.app.inject({ method: "POST", url: "/v1/bank-accounts/resolve", remoteAddress, headers: bearer(key), payload: { bank_code: "058", account_number: "0123456789" } }))
          .statusCode;
      // Three organizations, one IP: the IP's count runs out.
      expect(await resolve(await keyFor("did:privy:ipcount01"), "10.9.0.1")).toBe(200);
      expect(await resolve(await keyFor("did:privy:ipcount02"), "10.9.0.1")).toBe(200);
      const third = await keyFor("did:privy:ipcount03");
      const quote = await limited.app.inject({
        method: "POST",
        url: "/v1/quotes",
        remoteAddress: "10.9.0.1",
        headers: bearer(third),
        payload: { amount_ngn: "1500", bank_code: "058", account_number: "0123456789" },
      });
      expect(quote.statusCode).toBe(201);
      expect(await resolve(third, "10.9.0.1")).toBe(429);
      // IPv6 callers count by their /64: a fresh address in the same /64 is the same caller.
      expect(await resolve(third, "2001:db8:aa:bb::1")).toBe(200);
      expect(await resolve(third, "2001:db8:aa:bb::2")).toBe(200);
      expect(await resolve(third, "2001:db8:aa:bb:ffff::9")).toBe(200);
      expect(await resolve(third, "2001:db8:aa:bb:1:2:3:4")).toBe(429);
      expect(await resolve(third, "2001:db8:aa:bc::1")).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("limits sign-in per caller IP", async () => {
    const limited = await harness({ limits: { auth: 2 } });
    try {
      const challenge = (remoteAddress: string) =>
        limited.app.inject({ method: "GET", url: `/v1/auth/stellar?account=${Keypair.random().publicKey()}`, remoteAddress });
      expect((await challenge("10.8.0.1")).statusCode).toBe(200);
      expect((await challenge("10.8.0.1")).statusCode).toBe(200);
      const refused = await challenge("10.8.0.1");
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ code: "rate_limited" });
      const token = await limited.app.inject({ method: "POST", url: "/v1/auth/stellar", remoteAddress: "10.8.0.1", payload: { transaction: "AAAA" } });
      expect(token.statusCode).toBe(429);
      expect((await challenge("10.8.0.2")).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("counts agents behind a trusted proxy (the MCP server) one by one, and ignores the header from anyone else", async () => {
    const viaMcp = (agentIp: string, remoteAddress = "127.0.0.1") =>
      h.app.inject({ method: "GET", url: "/v1/public/price?amount_ngn=50000", remoteAddress, headers: { "x-forwarded-for": agentIp } });
    expect((await viaMcp("198.51.100.1")).statusCode).toBe(200);
    expect((await viaMcp("198.51.100.1")).statusCode).toBe(200);
    expect((await viaMcp("198.51.100.1")).statusCode).toBe(429);
    expect((await viaMcp("198.51.100.2")).statusCode).toBe(200);
    // A caller that is not the proxy cannot pick a fresh address per request.
    const direct = from();
    expect((await viaMcp("198.51.100.3", direct)).statusCode).toBe(200);
    expect((await viaMcp("198.51.100.4", direct)).statusCode).toBe(200);
    expect((await viaMcp("198.51.100.5", direct)).statusCode).toBe(429);
  });

  it("gives an indicative price with the fee on its own line, and creates nothing at the anchor", async () => {
    const remoteAddress = from();
    const res = await h.app.inject({ method: "GET", url: "/v1/public/price?amount_ngn=50000", remoteAddress });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ amount_ngn: "50000.00", pay_usdc: "36.1516854", fee_usdc: "0.1807585", total_usdc: "36.3324439", indicative: true });
    expect(h.anchor.quotes.size).toBe(0);
    const small = await h.app.inject({ method: "GET", url: "/v1/public/price?amount_ngn=1", remoteAddress });
    expect(small.statusCode).toBe(422);
    expect(small.json()).toMatchObject({ code: "invalid_amount" });
    const limited = await h.app.inject({ method: "GET", url: "/v1/public/price?amount_ngn=50000", remoteAddress });
    expect(limited.statusCode).toBe(429);
  });

  it("caps unpaid x402 payout requests across every caller, so many addresses cannot use up the anchor's limit", async () => {
    const limited = await harness({ limits: { x402_all: 2 } });
    try {
      const ask = (remoteAddress: string, reference: string, headers: Record<string, string> = {}) =>
        limited.app.inject({
          method: "POST",
          url: "/v1/x402/payouts",
          remoteAddress,
          headers,
          payload: { amount_ngn: "20000", bank_code: "058", account_number: "0123456789", reference, refund_to: Keypair.random().publicKey() },
        });
      expect((await ask("10.7.0.1", "cap-1")).statusCode).toBe(402);
      expect((await ask("10.7.0.2", "cap-2")).statusCode).toBe(402);
      const third = await ask("10.7.0.3", "cap-3");
      expect(third.statusCode).toBe(429);
      expect(third.json()).toMatchObject({ code: "rate_limited" });
      expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
      // A call that carries a payment is not a new quote and is not counted here.
      expect((await ask("10.7.0.4", "cap-1", { "payment-signature": "not-a-payment" })).statusCode).not.toBe(429);
    } finally {
      await limited.close();
    }
  });

  it("serves an x402 payout's receipt by id, and nothing for other payouts", async () => {
    const agent = Keypair.random().publicKey();
    const created = await h.app.inject({
      method: "POST",
      url: "/v1/x402/payouts",
      payload: { amount_ngn: "20000", bank_code: "058", account_number: "0123456789", reference: "r-1", refund_to: agent },
    });
    expect(created.statusCode).toBe(402);
    const id = created.json<{ payout: { id: string; status: string } }>().payout.id;

    const before = await h.app.inject({ method: "GET", url: `/v1/x402/payouts/${id}/receipt` });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({
      payout_id: id,
      status: "awaiting_funds",
      amount_ngn: "20000.00",
      fee_usdc: "0.1807585",
      executed_rate: "1383.0613830",
      reference_rate: "1397.0317000",
      gap_bps: 100,
      gap: "You received 1% fewer naira than the CBN rate",
      // Not funded yet: the name is masked, so reading an unpaid payout is no free name lookup.
      bank: { account_name: "A** O*****", account_number: "******6789" },
      receipt: null,
      settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    });

    const anchorId = [...h.anchor.payouts.keys()][0] ?? "";
    h.anchor.move(anchorId, { status: "paid", deposit_tx: "d".repeat(64), receipt_tx: "e".repeat(64), bank_reference: "API-TRANSFER-1" });
    // Polling by id reads the anchor at most every few seconds per payout, so it cannot flood the anchor.
    const reads = () => h.anchor.calls.filter((c) => c.startsWith("GET /payouts/")).length;
    const readsBefore = reads();
    for (let i = 0; i < 5; i++) expect((await h.app.inject({ method: "GET", url: `/v1/x402/payouts/${id}` })).json()).toMatchObject({ status: "awaiting_funds" });
    expect(reads()).toBe(readsBefore);
    await h.db.query("update payouts set synced_at = now() - interval '1 minute' where id = $1", [id]);
    const after = await h.app.inject({ method: "GET", url: `/v1/x402/payouts/${id}/receipt` });
    expect(after.json()).toMatchObject({
      status: "paid",
      bank_reference: "API-TRANSFER-1",
      receipt: { tx: "e".repeat(64), url: `https://stellar.expert/explorer/testnet/tx/${"e".repeat(64)}` },
      bank: { account_name: "ADA OKAFOR" },
    });

    const unknown = await h.app.inject({ method: "GET", url: "/v1/x402/payouts/po_nope/receipt" });
    expect(unknown.statusCode).toBe(404);
  });
});
