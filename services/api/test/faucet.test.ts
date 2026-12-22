import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { readFaucetConfig } from "../src/config.js";
import { bearer, harness, url, type Harness } from "./helpers.js";

const WALLET_A = "CDBFRD6TQJ23JGSUW7YI7JHVVQTN6SSQ4CIWMXZN6NKGYUMBNATC4O6T";
const WALLET_B = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";

/** Signs a new person in and, unless told not to, gives them a ready passkey wallet. */
async function person(h: Harness, wallet: string | null): Promise<{ token: string }> {
  const who = Keypair.random();
  const token = await h.stellarToken(who);
  const me = await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) });
  const userId = me.json<{ id: string }>().id;
  if (wallet) {
    await h.db.query(
      "insert into passkey_wallets (user_id, contract_id, credential_id, public_key, status) values ($1, $2, $3, $4, 'ready')",
      [userId, wallet, "c".repeat(20), `04${"ab".repeat(64)}`],
    );
  }
  return { token };
}

describe.skipIf(!url)("the test USDC faucet for passkey wallets", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  it("pays the person's own wallet once a day, and says when they may claim again", async () => {
    const sent: { wallet: string; amount: bigint }[] = [];
    h = await harness({ faucet: { send: (wallet, amount) => (sent.push({ wallet, amount }), Promise.resolve("ab".repeat(32))) } });
    const { token } = await person(h, WALLET_A);

    const before = await h.app.inject({ method: "GET", url: "/v1/me/faucet", headers: bearer(token) });
    expect(before.json()).toMatchObject({ wallet: WALLET_A, amount_usdc: "25.0000000", next_claim_at: null, available: true });

    const claim = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token) });
    expect(claim.statusCode).toBe(201);
    expect(claim.json()).toMatchObject({ wallet: WALLET_A, amount_usdc: "25.0000000", tx_hash: "ab".repeat(32) });
    expect(sent).toEqual([{ wallet: WALLET_A, amount: 250_000_000n }]);

    const again = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token) });
    expect(again.statusCode).toBe(429);
    expect(again.json().message).toMatch(/already got test USDC today/);
    expect(sent).toHaveLength(1);
    const after = await h.app.inject({ method: "GET", url: "/v1/me/faucet", headers: bearer(token) });
    expect(after.json().next_claim_at).toBe(claim.json().next_claim_at);
  });

  it("pays only PayLine passkey wallets: the caller chooses neither wallet nor amount", async () => {
    h = await harness({ faucet: {} });
    const { token } = await person(h, null);
    const none = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token) });
    expect(none.statusCode).toBe(404);
    expect(none.json().message).toMatch(/create your passkey wallet first/);
    const steered = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token), payload: { wallet: WALLET_B, amount: "1000" } });
    expect(steered.statusCode).toBe(404);
    expect((await h.app.inject({ method: "POST", url: "/v1/me/faucet" })).statusCode).toBe(401);
  });

  it("stops at the daily total for everyone, and when the faucet is short", async () => {
    h = await harness({ faucet: { limits: { perClaim: 250_000_000n, perDay: 250_000_000n } } });
    const first = await person(h, WALLET_A);
    const second = await person(h, WALLET_B);
    expect((await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(first.token) })).statusCode).toBe(201);
    const capped = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(second.token) });
    expect(capped.statusCode).toBe(429);
    expect(capped.json().message).toMatch(/today's test USDC for everyone/);
    expect((await h.app.inject({ method: "GET", url: "/v1/me/faucet", headers: bearer(second.token) })).json().available).toBe(false);
    await h.close();

    h = await harness({ faucet: { balance: () => Promise.resolve(1n) } });
    const poor = await person(h, WALLET_A);
    const short = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(poor.token) });
    expect(short.statusCode).toBe(429);
    expect(short.json().message).toMatch(/out of test USDC/);
  });

  it("records nothing when the transfer fails, so the person can try again", async () => {
    let fail = true;
    h = await harness({ faucet: { send: () => (fail ? Promise.reject(new Error("rpc down")) : Promise.resolve("cd".repeat(32))) } });
    const { token } = await person(h, WALLET_A);
    const failed = await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token) });
    expect(failed.statusCode).toBe(503);
    expect(failed.json().message).toMatch(/not sent: rpc down/);
    expect((await h.db.query("select 1 from faucet_claims")).rowCount).toBe(0);
    fail = false;
    expect((await h.app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token) })).statusCode).toBe(201);
  });

  it("hands out one claim at a time, even when two arrive together", async () => {
    h = await harness({ faucet: { send: () => new Promise<string>((r) => setTimeout(() => r(randomBytes(32).toString("hex")), 50)) } });
    const app = h.app;
    const { token } = await person(h, WALLET_A);
    const both = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/v1/me/faucet", headers: bearer(token) })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 429]);
    expect((await h.db.query("select 1 from faucet_claims")).rowCount).toBe(1);
  });
});

describe("faucet settings", () => {
  it("is off without a key, defaults to 25 USDC a claim and 500 a day, and refuses bad amounts", () => {
    expect(readFaucetConfig({})).toBeUndefined();
    const secret = Keypair.random().secret();
    expect(readFaucetConfig({ FAUCET_SECRET: secret })).toMatchObject({ perClaim: 250_000_000n, perDay: 5_000_000_000n });
    expect(readFaucetConfig({ FAUCET_SECRET: secret, FAUCET_USDC_PER_CLAIM: "10.5" })?.perClaim).toBe(105_000_000n);
    expect(() => readFaucetConfig({ FAUCET_SECRET: "nope" })).toThrow(/not a Stellar secret/);
    expect(() => readFaucetConfig({ FAUCET_SECRET: secret, FAUCET_USDC_PER_CLAIM: "500" })).toThrow(/at most 100/);
    expect(() => readFaucetConfig({ FAUCET_SECRET: secret, FAUCET_USDC_PER_CLAIM: "50", FAUCET_USDC_PER_DAY: "10" })).toThrow(/at least/);
  });
});
