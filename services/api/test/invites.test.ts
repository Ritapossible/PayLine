import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { emailOf } from "../src/privy.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

const WALLET = "CDBFRD6TQJ23JGSUW7YI7JHVVQTN6SSQ4CIWMXZN6NKGYUMBNATC4O6T";

describe("reading the verified email from a Privy identity token", () => {
  it("takes an email login first, then a Google login's email, and ignores anything else", () => {
    expect(emailOf(JSON.stringify([{ type: "wallet", address: "0xabc" }, { type: "email", address: "Ada@Example.com" }]))).toBe("ada@example.com");
    expect(emailOf([{ type: "google_oauth", email: "tunde@gmail.com" }])).toBe("tunde@gmail.com");
    expect(emailOf("not json")).toBeNull();
    expect(emailOf([{ type: "email", address: "no-at-sign" }])).toBeNull();
    expect(emailOf(undefined)).toBeNull();
  });
});

describe.skipIf(!url)("account types and invites by email", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(() => truncate(h.db));

  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", path: string, token: string, payload?: object) => {
    const res = await h.app.inject({ method, url: path, headers: bearer(token), ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : null };
  };
  /** A person who signs in with Privy and has Privy vouch for their email. */
  async function emailUser(did: string, email: string) {
    const token = await h.privyToken(did);
    const identity = await h.privyToken(did, { claims: { linked_accounts: JSON.stringify([{ type: "email", address: email }]) } });
    const res = await call("POST", "/v1/me/email", token, { identity_token: identity });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.email).toBe(email.toLowerCase());
    return { token, id: res.body.id as string };
  }

  it("lets a person choose business or individual, and change it later", async () => {
    const token = await h.privyToken("did:privy:kind001");
    expect((await call("GET", "/v1/me", token)).body.organization.kind).toBeNull();
    expect((await call("PUT", "/v1/organization/kind", token, { kind: "business" })).body.organization.kind).toBe("business");
    expect((await call("PUT", "/v1/organization/kind", token, { kind: "individual" })).body.organization.kind).toBe("individual");
    expect((await call("PUT", "/v1/organization/kind", token, { kind: "agent" })).status).toBe(400);
  });

  it("stores only the email Privy signed for this same person", async () => {
    const ada = await emailUser("did:privy:ada001", "Ada@Example.com");
    const someoneElse = await h.privyToken("did:privy:eve001", { claims: { linked_accounts: JSON.stringify([{ type: "email", address: "eve@example.com" }]) } });
    expect((await call("POST", "/v1/me/email", ada.token, { identity_token: someoneElse })).status).toBe(403);
    const forged = await h.privyToken("did:privy:ada001", { audience: "another-app", claims: { linked_accounts: "[]" } });
    expect((await call("POST", "/v1/me/email", ada.token, { identity_token: forged })).status).toBe(401);
    const tunde = await h.privyToken("did:privy:tun001");
    const sameEmail = await h.privyToken("did:privy:tun001", { claims: { linked_accounts: JSON.stringify([{ type: "email", address: "ada@example.com" }]) } });
    expect((await call("POST", "/v1/me/email", tunde, { identity_token: sameEmail })).status).toBe(409);
  });

  it("invites by email: waits for sign-up, then the wallet, and uses the invitee's own address", async () => {
    const boss = await h.privyToken("did:privy:boss01");
    expect((await call("POST", "/v1/email-invites", boss, { email: "tunde@example.com" })).status).toBe(403);
    await call("PUT", "/v1/organization/kind", boss, { kind: "business" });
    

    const made = await call("POST", "/v1/email-invites", boss, { email: " Tunde@Example.com ", name: "Tunde" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ email: "tunde@example.com", name: "Tunde", state: "waiting_for_signup", owner: null });
    expect((await call("POST", "/v1/email-invites", boss, { email: "tunde@example.com" })).status).toBe(200);
    expect((await call("POST", "/v1/email-invites", boss, { email: "nope" })).status).toBe(400);
    const early = await call("POST", `/v1/email-invites/${made.body.id}/send`, boss);
    expect(early.status).toBe(400);
    expect(early.body.message).toMatch(/hasn't joined PayLine yet/);

    const tunde = await emailUser("did:privy:tun002", "tunde@example.com");
    expect((await call("GET", "/v1/email-invites", boss)).body.data[0].state).toBe("waiting_for_wallet");
    expect((await call("GET", "/v1/me/invites", tunde.token)).body.data).toEqual([expect.objectContaining({ id: made.body.id, state: "waiting_for_wallet" })]);

    await h.db.query("insert into passkey_wallets (user_id, contract_id, credential_id, public_key, status) values ($1, $2, $3, $4, 'ready')", [tunde.id, WALLET, "c".repeat(20), `04${"ab".repeat(64)}`]);
    const ready = (await call("GET", "/v1/email-invites", boss)).body.data[0];
    expect(ready).toMatchObject({ state: "ready", owner: WALLET });

    // This business doesn't run the payroll contract, so the on-chain invite is refused.
    expect((await call("POST", `/v1/email-invites/${made.body.id}/send`, boss)).status).toBe(403);
    // Another business can't see or cancel it.
    const other = await h.privyToken("did:privy:other1");
    expect((await call("DELETE", `/v1/email-invites/${made.body.id}`, other)).status).toBe(404);
    expect((await call("DELETE", `/v1/email-invites/${made.body.id}`, boss)).status).toBe(204);
    expect((await call("GET", "/v1/me/invites", tunde.token)).body.data).toEqual([]);
  });

  it("lets the payroll employer send the on-chain invite, naming the invitee's address", async () => {
    h.registry.reset();
    const employer = await h.stellarToken(h.registry.treasury);
    await call("PUT", "/v1/organization/kind", employer, { kind: "business" });
    const worker = Keypair.random();
    const workerToken = await h.stellarToken(worker);
    const workerId = (await call("GET", "/v1/me", workerToken)).body.id;
    await h.db.query("update users set email = 'ngozi@example.com' where id = $1", [workerId]);
    const made = await call("POST", "/v1/email-invites", employer, { email: "ngozi@example.com" });
    expect(made.body).toMatchObject({ state: "ready", owner: worker.publicKey() });
    const sent = await call("POST", `/v1/email-invites/${made.body.id}/send`, employer);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.kind).toBe("invite_payee");
    const state = async () => (await call("GET", "/v1/email-invites", employer)).body.data[0];
    const txIs = (status: string) => h.db.query("update prepared_txs set status = $2 where id = $1", [sent.body.id, status]);

    // Prepared but not signed yet: still ready, and preparing again is allowed.
    expect(await state()).toMatchObject({ state: "ready", owner: worker.publicKey(), sent_tx_id: null });
    // Signed and on its way: a second invite is refused, so the payee can't be invited twice.
    await txIs("pending");
    expect(await state()).toMatchObject({ state: "sending", owner: worker.publicKey(), sent_tx_id: sent.body.id });
    expect((await call("POST", `/v1/email-invites/${made.body.id}/send`, employer)).body).toMatchObject({ code: "invite_already_sent" });
    // It failed on chain: ready to send again.
    await txIs("failed");
    expect(await state()).toMatchObject({ state: "ready", sent_tx_id: null });
    // It succeeded: sent, and refused again.
    await txIs("succeeded");
    expect(await state()).toMatchObject({ state: "sent", owner: worker.publicKey(), sent_tx_id: sent.body.id });
    const again = await call("POST", `/v1/email-invites/${made.body.id}/send`, employer);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("invite_already_sent");
    expect((await call("GET", "/v1/me/invites", workerToken)).body.data[0]).toMatchObject({ state: "sent" });

    // The worker accepts the on-chain invite: accepted, and nothing is left for them to do.
    const payeeId = h.registry.seedPayee(worker.publicKey(), null);
    await h.db.query("update prepared_txs set payee_id = $2 where id = $1", [sent.body.id, payeeId]);
    const accept = await call("POST", `/v1/payees/${payeeId}/accept`, workerToken, { naira_bps: 0, usdc_wallet: worker.publicKey() });
    expect(accept.status, JSON.stringify(accept.body)).toBe(201);
    expect(await state()).toMatchObject({ state: "sent" }); // prepared, not on chain yet
    await h.db.query("update prepared_txs set status = 'succeeded' where id = $1", [accept.body.id]);
    expect(await state()).toMatchObject({ state: "accepted", owner: worker.publicKey() });
    expect((await call("GET", "/v1/me/invites", workerToken)).body.data[0]).toMatchObject({ state: "accepted" });
    expect((await call("POST", `/v1/email-invites/${made.body.id}/send`, employer)).body.code).toBe("invite_already_sent");
  });
});
