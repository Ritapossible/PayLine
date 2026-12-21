import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { signIn } from "../src/accounts.js";
import { DASHBOARD, bearer, harness, truncate, url, type Harness } from "./helpers.js";

interface MeBody {
  id: string;
  sign_in_methods: { provider: string; subject: string }[];
  organization: { id: string; name: string; role: string };
  network: string;
}

describe.skipIf(!url)("sign-in and accounts", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(() => truncate(h.db));

  const me = async (token: string) => {
    const res = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) });
    expect(res.statusCode).toBe(200);
    return res.json<MeBody>();
  };

  it("creates a user and an organization on first Privy sign-in, and finds them again", async () => {
    const first = await me(await h.privyToken("did:privy:ada001"));
    expect(first.id).toMatch(/^us_/);
    expect(first.organization).toMatchObject({ name: "My organization", role: "owner" });
    expect(first.sign_in_methods).toEqual([{ provider: "privy", subject: "did:privy:ada001", linked_at: expect.any(String) }]);
    expect(first.network).toBe("stellar:testnet");

    const again = await me(await h.privyToken("did:privy:ada001"));
    expect(again.id).toBe(first.id);
    expect(again.organization.id).toBe(first.organization.id);
  });

  it("notes when an identity was last seen at most once a minute, not on every request", async () => {
    const token = await h.privyToken("did:privy:seen001");
    await me(token);
    const seen = async () =>
      (await h.db.query<{ last_seen_at: Date }>("select last_seen_at from identities where subject = 'did:privy:seen001'")).rows[0]?.last_seen_at.getTime();
    await h.db.query("update identities set last_seen_at = now() - interval '30 seconds' where subject = 'did:privy:seen001'");
    const recent = await seen();
    await me(token);
    expect(await seen()).toBe(recent);
    await h.db.query("update identities set last_seen_at = now() - interval '2 minutes' where subject = 'did:privy:seen001'");
    const old = await seen();
    await me(token);
    expect(await seen()).toBeGreaterThan((old ?? 0) + 60_000);
  });

  it("signs in with a Stellar account through SEP-10", async () => {
    const wallet = Keypair.random();
    const body = await me(await h.stellarToken(wallet));
    expect(body.sign_in_methods).toEqual([{ provider: "stellar", subject: wallet.publicKey(), linked_at: expect.any(String) }]);
  });

  it("links a Stellar wallet to a Privy account so both reach the same account", async () => {
    const privy = await h.privyToken("did:privy:ada002");
    const wallet = Keypair.random();
    const linked = await h.app.inject({
      method: "POST",
      url: "/v1/me/sign-in-methods",
      headers: bearer(privy),
      payload: { token: await h.stellarToken(wallet) },
    });
    expect(linked.statusCode).toBe(200);
    const body = linked.json<MeBody>();
    expect(body.sign_in_methods.map((m) => m.provider).sort()).toEqual(["privy", "stellar"]);

    const viaWallet = await me(await h.stellarToken(wallet));
    expect(viaWallet.id).toBe(body.id);
    expect(viaWallet.organization.id).toBe(body.organization.id);

    // Linking the same wallet again is a no-op.
    const repeat = await h.app.inject({ method: "POST", url: "/v1/me/sign-in-methods", headers: bearer(privy), payload: { token: await h.stellarToken(wallet) } });
    expect(repeat.statusCode).toBe(200);
  });

  it("never moves a sign-in method that belongs to someone else", async () => {
    const wallet = Keypair.random();
    await me(await h.stellarToken(wallet)); // the wallet now has its own account
    const res = await h.app.inject({
      method: "POST",
      url: "/v1/me/sign-in-methods",
      headers: bearer(await h.privyToken("did:privy:ada003")),
      payload: { token: await h.stellarToken(wallet) },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "identity_in_use" });
  });

  it("refuses a second wallet of the same kind instead of replacing the first", async () => {
    const privy = await h.privyToken("did:privy:ada004");
    const link = async (w: Keypair) =>
      h.app.inject({ method: "POST", url: "/v1/me/sign-in-methods", headers: bearer(privy), payload: { token: await h.stellarToken(w) } });
    expect((await link(Keypair.random())).statusCode).toBe(200);
    const second = await link(Keypair.random());
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: "identity_conflict" });
  });

  it("refuses bad tokens with 401 and a stable code", async () => {
    for (const authorization of [undefined, "Bearer", "Bearer not-a-jwt", "Basic abc", `Bearer ${await h.privyToken("did:privy:x1", { audience: "otherapp0001" })}`]) {
      const res = await h.app.inject({ method: "GET", url: "/v1/me", headers: authorization ? { authorization } : {} });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ code: "unauthorized", network: "stellar:testnet" });
    }
  });

  it("creates exactly one account when the same person signs in twice at once", async () => {
    const identity = { provider: "privy", subject: "did:privy:race01" } as const;
    const sessions = await Promise.all(Array.from({ length: 8 }, () => signIn(h.db, identity)));
    expect(new Set(sessions.map((s) => s.userId)).size).toBe(1);
    const users = await h.db.query("select count(*)::int as n from users");
    expect(users.rows[0]).toEqual({ n: 1 });
  });

  it("renames the organization", async () => {
    const token = await h.privyToken("did:privy:ada005");
    const res = await h.app.inject({ method: "PATCH", url: "/v1/organization", headers: bearer(token), payload: { name: "  Okafor Foods  " } });
    expect(res.statusCode).toBe(200);
    expect(res.json<MeBody>().organization.name).toBe("Okafor Foods");
    const blank = await h.app.inject({ method: "PATCH", url: "/v1/organization", headers: bearer(token), payload: { name: "   " } });
    expect(blank.json()).toMatchObject({ code: "invalid_request" });
  });

  it("answers the dashboard's CORS preflight and ignores other origins", async () => {
    const ok = await h.app.inject({ method: "OPTIONS", url: "/v1/me", headers: { origin: DASHBOARD, "access-control-request-method": "GET" } });
    expect(ok.statusCode).toBe(204);
    expect(ok.headers["access-control-allow-origin"]).toBe(DASHBOARD);
    const other = await h.app.inject({ method: "GET", url: "/health", headers: { origin: "https://evil.example" } });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("publishes stellar.toml and which sign-in methods are on", async () => {
    const toml = await h.app.inject({ method: "GET", url: "/.well-known/stellar.toml" });
    expect(toml.body).toContain('WEB_AUTH_ENDPOINT="http://api.test/v1/auth/stellar"');
    const methods = await h.app.inject({ method: "GET", url: "/v1/auth/methods" });
    expect(methods.json()).toMatchObject({ privy: true, stellar: true });
  });
});

describe.skipIf(!url)("without a Privy app id", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness({ privy: false });
  });
  afterAll(() => h.close());

  it("turns email sign-in off with 503 and keeps Stellar sign-in working", async () => {
    const res = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(await h.privyToken("did:privy:ada009")) });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: "sign_in_unavailable" });
    const ok = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(await h.stellarToken(Keypair.random())) });
    expect(ok.statusCode).toBe(200);
  });
});
