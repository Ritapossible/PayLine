import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

interface KeyBody {
  id: string;
  name: string;
  hint: string;
  secret?: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

describe.skipIf(!url)("API keys", () => {
  let h: Harness;
  let owner: string;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    owner = await h.privyToken("did:privy:owner01");
  });

  const create = (token: string, name = "Payroll server") =>
    h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(token), payload: { name } });

  it("shows the secret once and stores only its hash", async () => {
    const res = await create(owner);
    expect(res.statusCode).toBe(201);
    const key = res.json<KeyBody>();
    expect(key.secret).toMatch(/^pl_test_[A-Za-z0-9_-]{32}$/);
    expect(key.hint).toBe(key.secret?.slice(0, 12));

    const stored = await h.db.query<{ secret_hash: Buffer }>("select secret_hash from api_keys where id = $1", [key.id]);
    expect(stored.rows[0]?.secret_hash.length).toBe(32);
    expect(JSON.stringify(stored.rows)).not.toContain(key.secret);

    const list = await h.app.inject({ method: "GET", url: "/v1/api-keys", headers: bearer(owner) });
    const data = list.json<{ data: KeyBody[] }>().data;
    expect(data).toHaveLength(1);
    expect(data[0]).not.toHaveProperty("secret");
  });

  it("authenticates with the key but keeps account routes for signed-in people", async () => {
    const { secret } = (await create(owner)).json<KeyBody>();
    const res = await h.app.inject({ method: "GET", url: "/v1/api-keys", headers: bearer(secret ?? "") });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "forbidden" });
    const used = await h.app.inject({ method: "GET", url: "/v1/api-keys", headers: bearer(owner) });
    expect(used.json<{ data: KeyBody[] }>().data[0]?.last_used_at).not.toBeNull();
  });

  it("stops a revoked key at once, and revoking twice is harmless", async () => {
    const key = (await create(owner)).json<KeyBody>();
    const revoked = await h.app.inject({ method: "DELETE", url: `/v1/api-keys/${key.id}`, headers: bearer(owner) });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json<KeyBody>().revoked_at).not.toBeNull();
    const again = await h.app.inject({ method: "DELETE", url: `/v1/api-keys/${key.id}`, headers: bearer(owner) });
    expect(again.json<KeyBody>().revoked_at).toBe(revoked.json<KeyBody>().revoked_at);

    const res = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key.secret ?? "") });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: "invalid_key" });
  });

  it("keeps each organization's keys to itself", async () => {
    const key = (await create(owner)).json<KeyBody>();
    const stranger = await h.privyToken("did:privy:stranger01");
    const del = await h.app.inject({ method: "DELETE", url: `/v1/api-keys/${key.id}`, headers: bearer(stranger) });
    expect(del.statusCode).toBe(404);
    const list = await h.app.inject({ method: "GET", url: "/v1/api-keys", headers: bearer(stranger) });
    expect(list.json<{ data: KeyBody[] }>().data).toEqual([]);
  });

  it("refuses look-alike and unknown keys", async () => {
    for (const secret of ["pl_test_short", `pl_test_${"A".repeat(32)}`, `pl_live_${"A".repeat(32)}`]) {
      const res = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(secret) });
      expect(res.statusCode).toBe(401);
    }
  });

  it("caps active keys per organization, even when created at once", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => create(owner, `key ${i}`)));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(20);
    expect(results.filter((r) => r.statusCode === 422).every((r) => r.json<{ code: string }>().code === "too_many_keys")).toBe(true);
  });

  it("enforces a key's own daily limits on the payouts made with it, even when they race", async () => {
    const created = await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(owner), payload: { name: "capped", daily_limit_ngn: "100000" } });
    expect(created.statusCode).toBe(201);
    const key = created.json<KeyBody & { daily_limit_ngn: string | null; daily_limit_usdc: string | null }>();
    expect(key).toMatchObject({ daily_limit_ngn: "100000.00", daily_limit_usdc: null });
    const secret = key.secret ?? "";
    const pay = async (reference: string, amount = "40000") => {
      const q = await h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(secret), payload: { amount_ngn: amount, bank_code: "058", account_number: "0123456789" } });
      return h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(secret), payload: { quote_id: q.json<{ id: string }>().id, reference } });
    };
    // Three at once against ₦100,000: two fit.
    const raced = await Promise.all(["a", "b", "c"].map((r) => pay(r)));
    expect(raced.map((r) => r.statusCode).sort()).toEqual([201, 201, 422]);
    const refused = raced.find((r) => r.statusCode === 422);
    expect(refused?.json()).toMatchObject({ code: "over_key_limit", message: "this API key's daily limit is ₦100000.00 per 24 hours" });
    // A repeat of a payout already made is still answered.
    const made = raced.find((r) => r.statusCode === 201)?.json<{ quote_id: string; reference: string }>();
    const repeat = await h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(secret), payload: { quote_id: made?.quote_id, reference: made?.reference } });
    expect(repeat.statusCode).toBe(200);
    // An expired payout moved no money: it stops counting.
    await h.db.query("update payouts set status = 'expired' where reference = $1", [made?.reference]);
    expect((await pay("d")).statusCode).toBe(201);

    // The owner changes the limits: a USDC limit as well, then none.
    const patched = await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(owner), payload: { daily_limit_ngn: null, daily_limit_usdc: "50" } });
    expect(patched.json()).toMatchObject({ daily_limit_ngn: null, daily_limit_usdc: "50.0000000" });
    expect((await pay("e", "1000")).json()).toMatchObject({ code: "over_key_limit", message: "this API key's daily limit is 50.0000000 USDC per 24 hours" });
    await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(owner), payload: { daily_limit_usdc: null } });
    expect((await pay("f", "1000")).statusCode).toBe(201);

    // While the anchor is slow to create one payout, its amount is held, but the key's lock is not:
    // another payout that fits goes through meanwhile, and one that would not fit is refused.
    await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(owner), payload: { daily_limit_ngn: "100000" } });
    await h.db.query("update payouts set status = 'expired' where created_by_key = $1", [key.id]);
    let open: () => void = () => undefined;
    h.anchor.payoutGate = new Promise((resolve) => (open = resolve));
    const slow = pay("slow");
    const held = async () => (await h.db.query("select reference from key_limit_holds where key_id = $1", [key.id])).rows.map((r) => (r as { reference: string }).reference);
    for (let i = 0; i < 200 && !(await held()).includes("slow"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await held()).toEqual(["slow"]);
    h.anchor.payoutGate = null;
    expect((await pay("beside")).statusCode).toBe(201);
    expect((await pay("over")).json()).toMatchObject({ code: "over_key_limit" });
    open();
    expect((await slow).statusCode).toBe(201);
    // Recorded payouts replace their holds; a refused or failed one leaves none.
    expect(await held()).toEqual([]);
    await h.db.query("update payouts set status = 'expired' where created_by_key = $1", [key.id]);
    const quote = await h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(secret), payload: { amount_ngn: "1000", bank_code: "058", account_number: "0123456789" } });
    h.anchor.failWith = { status: 503, code: "internal" };
    const failed = await h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(secret), payload: { quote_id: quote.json<{ id: string }>().id, reference: "anchor-down" } });
    h.anchor.failWith = null;
    expect(failed.json()).toMatchObject({ code: "anchor_unavailable" });
    expect(await held()).toEqual([]);

    // Only a signed-in owner sets limits, never the key itself; nonsense is refused.
    expect((await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(secret), payload: { daily_limit_ngn: null } })).statusCode).toBe(403);
    expect((await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(owner), payload: { daily_limit_ngn: "0" } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(owner), payload: {} })).statusCode).toBe(400);
    const stranger = await h.privyToken("did:privy:stranger02");
    expect((await h.app.inject({ method: "PATCH", url: `/v1/api-keys/${key.id}`, headers: bearer(stranger), payload: { daily_limit_ngn: null } })).statusCode).toBe(404);
  });

  it("validates the key name", async () => {
    for (const payload of [{}, { name: "" }, { name: "x".repeat(61) }, { name: "ok", extra: 1 }]) {
      const res = await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(owner), payload });
      expect(res.statusCode).toBe(400);
    }
  });
});
