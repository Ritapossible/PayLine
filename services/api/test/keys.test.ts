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

  it("validates the key name", async () => {
    for (const payload of [{}, { name: "" }, { name: "x".repeat(61) }, { name: "ok", extra: 1 }]) {
      const res = await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(owner), payload });
      expect(res.statusCode).toBe(400);
    }
  });
});
