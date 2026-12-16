import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyWebhook } from "@payline/sdk";
import { WebhookService, backoffMs, isPrivateAddress, postJson, signatureHeader, verifySignature } from "../src/webhooks.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

describe("webhook signatures and addresses", () => {
  it("signs t.body with HMAC-SHA256 and refuses tampered or old deliveries", () => {
    const now = 1_766_000_000;
    const header = signatureHeader("whsec_test", now, '{"a":1}');
    expect(header).toMatch(/^t=1766000000,v1=[0-9a-f]{64}$/);
    expect(verifySignature("whsec_test", header, '{"a":1}', now + 10)).toBe(true);
    expect(verifySignature("whsec_test", header, '{"a":2}', now)).toBe(false);
    expect(verifySignature("whsec_other", header, '{"a":1}', now)).toBe(false);
    expect(verifySignature("whsec_test", header, '{"a":1}', now + 301)).toBe(false);
    expect(verifySignature("whsec_test", "garbage", '{"a":1}', now)).toBe(false);
  });

  it("backs off from 30 seconds, doubling, at most an hour apart", () => {
    expect([1, 2, 3, 4, 8, 20].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000, 3_600_000, 3_600_000]);
  });

  it("knows private and local addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(a), a).toBe(false);
  });

  it("never posts to a private address unless allowed, also through a name that resolves to one", async () => {
    const opts = { allowPrivate: false, timeoutMs: 1_000 };
    expect(await postJson("http://127.0.0.1:9/hook", "{}", {}, opts)).toEqual({ status: null, error: "the URL points to a private address" });
    expect((await postJson("http://localhost:9/hook", "{}", {}, opts)).error).toContain("private address");
  });
});

/** A local receiver that records each delivery and answers with the next status in `answers` (then 200). */
class Receiver {
  readonly received: { headers: IncomingMessage["headers"]; body: string }[] = [];
  answers: number[] = [];
  server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      this.received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(this.answers.shift() ?? 200).end("ok");
    });
  });
  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/payline`;
  }
  start(): Promise<void> {
    return new Promise((done) => this.server.listen(0, "127.0.0.1", done));
  }
  stop(): Promise<void> {
    return new Promise((done) => this.server.close(() => done()));
  }
}

interface EndpointBody {
  id: string;
  url: string;
  events: string[];
  secret?: string;
}

describe.skipIf(!url)("signed webhooks", () => {
  let h: Harness;
  let user: string;
  let key: string;
  const receiver = new Receiver();
  beforeAll(async () => {
    h = await harness();
    await receiver.start();
  });
  afterAll(async () => {
    await receiver.stop();
    await h.close();
  });
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    receiver.received.length = 0;
    receiver.answers = [];
    user = await h.privyToken("did:privy:developer01");
    key = (await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(user), payload: { name: "server" } })).json<{ secret: string }>().secret;
  });

  const addEndpoint = async (payload: object = { url: receiver.url }) => {
    const res = await h.app.inject({ method: "POST", url: "/v1/webhook-endpoints", headers: bearer(user), payload });
    expect(res.statusCode).toBe(201);
    return res.json<EndpointBody>();
  };
  /** Creates a payout with the API key and returns its id and the anchor's id for it. */
  const newPayout = async (reference: string) => {
    const quote = await h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(key), payload: { amount_ngn: "50000", bank_code: "058", account_number: "0123456789" } });
    const payout = await h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(key), payload: { quote_id: quote.json<{ id: string }>().id, reference } });
    const id = payout.json<{ id: string }>().id;
    const stored = await h.db.query<{ anchor_payout_id: string }>("select anchor_payout_id from payouts where id = $1", [id]);
    return { id, anchorId: stored.rows[0]?.anchor_payout_id ?? "" };
  };
  const read = (id: string) => h.app.inject({ method: "GET", url: `/v1/payouts/${id}`, headers: bearer(key) });

  it("manages endpoints as a signed-in person only, showing the secret once", async () => {
    const asKey = await h.app.inject({ method: "POST", url: "/v1/webhook-endpoints", headers: bearer(key), payload: { url: receiver.url } });
    expect(asKey.statusCode).toBe(403);

    const created = await addEndpoint({ url: receiver.url, events: ["payout.paid"] });
    expect(created).toMatchObject({ url: receiver.url, events: ["payout.paid"] });
    expect(created.id).toMatch(/^we_/);
    expect(created.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(created.secret).toBe(h.webhooks.secretFor(created.id));
    // The secret is derived, never stored.
    const stored = await h.db.query("select * from webhook_endpoints");
    expect(JSON.stringify(stored.rows)).not.toContain(created.secret);

    const list = await h.app.inject({ method: "GET", url: "/v1/webhook-endpoints", headers: bearer(user) });
    expect(list.json<{ data: EndpointBody[] }>().data).toEqual([expect.objectContaining({ id: created.id })]);
    expect(list.json<{ data: EndpointBody[] }>().data[0]?.secret).toBeUndefined();

    const bad = await h.app.inject({ method: "POST", url: "/v1/webhook-endpoints", headers: bearer(user), payload: { url: receiver.url, events: ["payout.nope"] } });
    expect(bad.statusCode).toBe(400);

    const removed = await h.app.inject({ method: "DELETE", url: `/v1/webhook-endpoints/${created.id}`, headers: bearer(user) });
    expect(removed.json()).toMatchObject({ id: created.id, disabled_at: expect.any(String) });
    expect((await h.app.inject({ method: "GET", url: "/v1/webhook-endpoints", headers: bearer(user) })).json<{ data: unknown[] }>().data).toEqual([]);
    const other = await h.privyToken("did:privy:someoneelse");
    expect((await h.app.inject({ method: "DELETE", url: `/v1/webhook-endpoints/${created.id}`, headers: bearer(other) })).statusCode).toBe(404);
  });

  it("allows at most 10 endpoints per organization", async () => {
    for (let i = 0; i < 10; i++) await addEndpoint();
    const eleventh = await h.app.inject({ method: "POST", url: "/v1/webhook-endpoints", headers: bearer(user), payload: { url: receiver.url } });
    expect(eleventh.statusCode).toBe(422);
    expect(eleventh.json()).toMatchObject({ code: "too_many_endpoints" });
  });

  it("refuses URLs that are not public https outside local development", async () => {
    const strict = new WebhookService({ db: h.db, secretKey: "w".repeat(32) });
    const session = { userId: "u", organizationId: "o", via: { provider: "privy", subject: "x" } } as never;
    for (const [u, message] of [
      ["http://hooks.example.com/x", "https"],
      ["https://localhost/x", "public address"],
      ["https://10.0.0.5/x", "public address"],
      ["https://[::1]/x", "public address"],
      ["https://user:pass@hooks.example.com/x", "user name or password"],
      ["not a url", "absolute URL"],
    ] as const) {
      await expect(strict.create(session, u), u).rejects.toThrow(message);
    }
  });

  it("delivers signed events in order for each payout: payout.settled before payout.paid", async () => {
    const endpoint = await addEndpoint();
    const p = await newPayout("hook-1");
    h.anchor.move(p.anchorId, { status: "settled", deposit_tx: "d".repeat(64), receipt_tx: "r".repeat(64) });
    await read(p.id);
    h.anchor.move(p.anchorId, { status: "paid", bank_reference: "API-TRANSFER-1" });
    await read(p.id);

    // The first run sends payout.settled only; payout.paid waits for it.
    expect(await h.webhooks.deliverDue()).toBe(1);
    expect(await h.webhooks.deliverDue()).toBe(1);
    expect(await h.webhooks.deliverDue()).toBe(0);

    expect(receiver.received.map((r) => r.headers["payline-event-type"])).toEqual(["payout.settled", "payout.paid"]);
    for (const r of receiver.received) {
      expect(verifySignature(endpoint.secret ?? "", String(r.headers["payline-signature"]), r.body)).toBe(true);
      // What a developer's receiver does with the SDK.
      const verified = await verifyWebhook({ secret: endpoint.secret ?? "", signature: String(r.headers["payline-signature"]), body: r.body });
      expect(verified.id).toBe(r.headers["payline-event-id"]);
      const event = JSON.parse(r.body) as { id: string; type: string; sequence: number; network: string; data: { payout: { id: string; status: string } } };
      expect(r.headers["payline-event-id"]).toBe(event.id);
      expect(event.network).toBe("stellar:testnet");
      expect(event.data.payout.id).toBe(p.id);
    }
    const [settled, paid] = receiver.received.map((r) => JSON.parse(r.body) as { sequence: number; data: { payout: { status: string; bank_reference: string | null } } });
    // Each event carries the payout as it was when the event happened.
    expect(settled?.data.payout.status).toBe("settled");
    expect(paid?.data.payout).toMatchObject({ status: "paid", bank_reference: "API-TRANSFER-1" });
    expect((paid?.sequence ?? 0) > (settled?.sequence ?? 0)).toBe(true);

    const deliveries = await h.app.inject({ method: "GET", url: `/v1/webhook-endpoints/${endpoint.id}/deliveries`, headers: bearer(user) });
    expect(deliveries.json<{ data: { event_type: string; status: string; attempts: number; last_status: number }[] }>().data).toEqual([
      expect.objectContaining({ event_type: "payout.paid", status: "delivered", attempts: 1, last_status: 200 }),
      expect.objectContaining({ event_type: "payout.settled", status: "delivered", attempts: 1, last_status: 200 }),
    ]);
  });

  it("sends only the events an endpoint asked for, and nothing from before it existed", async () => {
    const early = await newPayout("hook-early");
    h.anchor.move(early.anchorId, { status: "settled", receipt_tx: "r".repeat(64) });
    await read(early.id);
    await addEndpoint({ url: receiver.url, events: ["payout.paid"] });
    h.anchor.move(early.anchorId, { status: "paid", bank_reference: "API-TRANSFER-2" });
    await read(early.id);
    await h.webhooks.deliverDue();
    expect(receiver.received.map((r) => r.headers["payline-event-type"])).toEqual(["payout.paid"]);
  });

  it("retries with backoff, holds later events for the payout meanwhile, and gives up after 24 hours", async () => {
    // A little ahead of the database clock, so deliveries written just now are due.
    let now = new Date(Date.now() + 5_000);
    const clocked = new WebhookService({ db: h.db, secretKey: "w".repeat(32), allowPrivate: true, timeoutMs: 2_000, now: () => now });
    await addEndpoint();
    const p = await newPayout("hook-retry");
    h.anchor.move(p.anchorId, { status: "settled", receipt_tx: "r".repeat(64) });
    await read(p.id);
    h.anchor.move(p.anchorId, { status: "paid", bank_reference: "API-TRANSFER-3" });
    await read(p.id);

    receiver.answers = [500, 503];
    await clocked.deliverDue();
    expect(receiver.received).toHaveLength(1);
    const row = async () =>
      (await h.db.query<{ status: string; attempts: number; last_status: number | null; next_attempt_at: Date }>(
        "select d.status, d.attempts, d.last_status, d.next_attempt_at from webhook_deliveries d join events e on e.id = d.event_id where e.type = 'payout.settled'",
      )).rows[0];
    expect(await row()).toMatchObject({ status: "pending", attempts: 1, last_status: 500 });

    // Not due yet, and payout.paid waits behind it.
    await clocked.deliverDue();
    expect(receiver.received).toHaveLength(1);

    now = new Date(now.getTime() + 31_000);
    await clocked.deliverDue();
    expect(receiver.received).toHaveLength(2);
    expect(await row()).toMatchObject({ status: "pending", attempts: 2, last_status: 503 });

    now = new Date(now.getTime() + 61_000);
    await clocked.deliverDue(); // settled is delivered
    await clocked.deliverDue(); // then paid, no longer held
    expect(receiver.received.map((r) => r.headers["payline-event-type"])).toEqual(["payout.settled", "payout.settled", "payout.settled", "payout.paid"]);
    expect(await row()).toMatchObject({ status: "delivered", attempts: 3 });

    // An endpoint that never answers is given up on after 24 hours.
    const q = await newPayout("hook-dead");
    receiver.answers = Array.from({ length: 100 }, () => 500);
    h.anchor.move(q.anchorId, { status: "settled", receipt_tx: "s".repeat(64) });
    await read(q.id);
    const dead = async () =>
      (await h.db.query<{ status: string }>("select d.status from webhook_deliveries d join events e on e.id = d.event_id where e.payout_id = $1", [q.id])).rows[0]?.status;
    for (let i = 0; i < 40 && (await dead()) === "pending"; i++) {
      now = new Date(now.getTime() + 3_600_000);
      await clocked.deliverDue();
    }
    expect(await dead()).toBe("failed");
  });

  it("cancels pending deliveries when an endpoint is deleted, and queues nothing more for it", async () => {
    const endpoint = await addEndpoint();
    const p = await newPayout("hook-off");
    h.anchor.move(p.anchorId, { status: "settled", receipt_tx: "r".repeat(64) });
    await read(p.id);
    await h.app.inject({ method: "DELETE", url: `/v1/webhook-endpoints/${endpoint.id}`, headers: bearer(user) });
    h.anchor.move(p.anchorId, { status: "paid", bank_reference: "API-TRANSFER-4" });
    await read(p.id);
    expect(await h.webhooks.deliverDue()).toBe(0);
    expect(receiver.received).toHaveLength(0);
    const rows = await h.db.query<{ status: string }>("select status from webhook_deliveries");
    expect(rows.rows).toEqual([{ status: "cancelled" }]);
  });
});
