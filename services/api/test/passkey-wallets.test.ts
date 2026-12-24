import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { parseUsdc } from "@payline/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { addressAuth, passkeyKeyData, passkeySigner, signTreasuryEntry, withAuthSignature, type TreasuryRules } from "@payline/stellar";
import { failureCode, refusedError } from "../src/payroll.js";
import { ContractRefused } from "../src/registry.js";
import { DASHBOARD, bearer, harness, truncate, url, type Harness } from "./helpers.js";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

/** A passkey in software: what a phone's or laptop's authenticator does, for tests. */
function softPasskey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(String(jwk.x), "base64url"), Buffer.from(String(jwk.y), "base64url")]);
  const credentialId = randomBytes(20);
  const assert = (challenge: Uint8Array, o: { origin?: string; flags?: number; type?: string } = {}) => {
    const origin = o.origin ?? DASHBOARD;
    const authenticatorData = Buffer.concat([sha256(new URL(origin).hostname), Buffer.from([o.flags ?? 0x05]), Buffer.alloc(4)]);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: o.type ?? "webauthn.get", challenge: Buffer.from(challenge).toString("base64url"), origin }));
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha256(clientDataJSON)]), privateKey);
    return { authenticatorData, clientDataJSON, signature };
  };
  return { publicKey: raw, credentialId, assert };
}
type Passkey = ReturnType<typeof softPasskey>;

interface WalletBody {
  contract_id: string;
  credential_id: string;
  public_key: string;
  webauthn_verifier: string;
  rules: { account: string; registry: string; usdc: string; admin_rule: number; payroll_rule: number; usdc_rule: number };
  spending_limit: { usdc: string; period_ledgers: number; per_day: boolean } | null;
}

interface TxBody {
  id: string;
  kind: string;
  status: string;
  source: string;
  sign_with: string;
  xdr: string;
  hash: string;
  error_code: string | null;
  payee_id?: number | null;
}

describe.skipIf(!url)("passkey wallets", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.registry.reset();
  });

  const call = async <T = Record<string, unknown>>(method: "GET" | "POST" | "PUT", path: string, token: string, payload?: unknown) => {
    const res = await h.app.inject({ method, url: path, headers: bearer(token), ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: res.statusCode, body: res.json<T & { code?: string; message?: string }>() };
  };

  const challenge = async (token: string) => {
    const res = await call<{ challenge: string }>("POST", "/v1/passkey-wallet/challenge", token);
    expect(res.status).toBe(200);
    return res.body.challenge;
  };

  const createBody = (key: Passkey, c: string, o: Parameters<Passkey["assert"]>[1] = {}, limit = "250") => {
    const a = key.assert(Buffer.from(c, "base64url"), o);
    return {
      credential_id: key.credentialId.toString("base64url"),
      public_key: key.publicKey.toString("base64url"),
      challenge: c,
      authenticator_data: a.authenticatorData.toString("base64url"),
      client_data_json: a.clientDataJSON.toString("base64url"),
      signature: a.signature.toString("base64url"),
      daily_limit_usdc: limit,
    };
  };

  const createWallet = async (token: string, key: Passkey) => {
    const res = await call<WalletBody>("POST", "/v1/passkey-wallet", token, createBody(key, await challenge(token)));
    expect(res.status).toBe(201);
    return res.body;
  };

  /** Signs a prepared transaction's auth entries with the passkey, as the web app does. */
  const signAuth = async (tx: TxBody, wallet: WalletBody, key: Passkey): Promise<string[]> => {
    const parsed = TransactionBuilder.fromXDR(tx.xdr, Networks.TESTNET);
    if (!("operations" in parsed)) throw new Error("expected a transaction");
    const op = parsed.operations[0];
    if (op?.type !== "invokeHostFunction") throw new Error("expected a contract call");
    const rules: TreasuryRules = {
      account: wallet.rules.account,
      registry: wallet.rules.registry,
      usdc: wallet.rules.usdc,
      adminRule: wallet.rules.admin_rule,
      payrollRule: wallet.rules.payroll_rule,
      usdcRule: wallet.rules.usdc_rule,
    };
    const signer = passkeySigner(wallet.webauthn_verifier, passkeyKeyData(key.publicKey, key.credentialId), async (c) => key.assert(c));
    const signed = await Promise.all(
      (op.auth ?? []).map((e) =>
        signTreasuryEntry(e, {
          networkPassphrase: Networks.TESTNET,
          validUntilLedger: addressAuth(e)?.credentials.signatureExpirationLedger ?? 0,
          rules,
          signer,
        }),
      ),
    );
    return signed.map((e) => e.toXDR("base64"));
  };

  it("is offered, and creates a wallet owned by the passkey that becomes the account's Stellar wallet", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/auth/methods" })).json()).toMatchObject({ passkey_wallet: true });
    const token = await h.privyToken("did:privy:ngozi01");
    const key = softPasskey();
    const wallet = await createWallet(token, key);
    expect(wallet.contract_id).toMatch(/^C[A-Z2-7]{55}$/);
    expect(wallet.public_key).toBe(key.publicKey.toString("hex"));
    expect(wallet.rules).toMatchObject({ account: wallet.contract_id, admin_rule: 0, payroll_rule: 1, usdc_rule: 2 });

    const deployed = h.registry.wallets.get(wallet.contract_id);
    expect(deployed?.settings).toEqual({ spendingLimit: 2_500_000_000n, periodLedgers: 17_280 });
    expect(Buffer.from(deployed?.publicKey ?? []).equals(key.publicKey)).toBe(true);

    const me = await call<{ sign_in_methods: { provider: string; subject: string }[] }>("GET", "/v1/me", token);
    expect(me.body.sign_in_methods.map((m) => [m.provider, m.subject])).toEqual(
      expect.arrayContaining([
        ["privy", "did:privy:ngozi01"],
        ["stellar", wallet.contract_id],
      ]),
    );
    const read = await call<WalletBody>("GET", "/v1/passkey-wallet", token);
    expect(read.body.spending_limit).toEqual({ usdc: "250.0000000", period_ledgers: 17_280, per_day: true });
  });

  it("shows what each of the person's wallets holds, and nothing to a stranger", async () => {
    const token = await h.privyToken("did:privy:ngozi03");
    expect((await call("GET", "/v1/me/balances", token)).body).toMatchObject({ wallets: [] });
    const wallet = await createWallet(token, softPasskey());
    h.registry.balances.set(wallet.contract_id, 125_000_0000n);
    h.registry.xlm.set(wallet.contract_id, 3_500_0000n);
    const res = await call<{ wallets: unknown[] }>("GET", "/v1/me/balances", token);
    expect(res.status).toBe(200);
    expect(res.body.wallets).toEqual([
      {
        address: wallet.contract_id,
        kind: "passkey_wallet",
        usdc: "125.0000000",
        xlm: "3.5000000",
        url: `https://stellar.expert/explorer/testnet/contract/${wallet.contract_id}`,
      },
    ]);
    // Someone else sees only their own (no) wallets.
    expect((await call("GET", "/v1/me/balances", await h.privyToken("did:privy:other"))).body).toMatchObject({ wallets: [] });
    expect((await h.app.inject({ method: "GET", url: "/v1/me/balances" })).statusCode).toBe(401);
  });

  it("reuses a balance for 20 seconds, then reads it again, and never keeps a failed read", async () => {
    const token = await h.privyToken("did:privy:ngozi04");
    const wallet = await createWallet(token, softPasskey());
    const usdc = async () => (await call<{ wallets: { usdc: string }[] }>("GET", "/v1/me/balances", token)).body.wallets[0]?.usdc;
    h.registry.balances.set(wallet.contract_id, 10_0000000n);
    expect(await usdc()).toBe("10.0000000");
    h.registry.balances.set(wallet.contract_id, 20_0000000n);
    expect(await usdc()).toBe("10.0000000");
    h.clock.offsetMs += 21_000;
    expect(await usdc()).toBe("20.0000000");

    h.clock.offsetMs += 21_000;
    h.registry.failing = true;
    try {
      expect((await call("GET", "/v1/me/balances", token)).status).toBe(503);
    } finally {
      h.registry.failing = false;
    }
    expect(await usdc()).toBe("20.0000000");
  });

  it("refuses an assertion that is not this server's fresh challenge from a verified person on our site", async () => {
    const token = await h.privyToken("did:privy:ngozi02");
    const key = softPasskey();
    const post = (body: object) => call("POST", "/v1/passkey-wallet", token, body);

    let c = await challenge(token);
    expect((await post(createBody(key, c, { origin: "https://evil.example" }))).body.message).toContain("site this API does not serve");
    // A challenge is used up even by a failed try.
    expect((await post(createBody(key, c))).body.message).toContain("unknown, used or expired");

    c = await challenge(token);
    expect((await post(createBody(key, c, { flags: 0x01 }))).body.message).toContain("did not verify the person");
    c = await challenge(token);
    expect((await post(createBody(key, c, { type: "webauthn.create" }))).body.message).toContain("not a passkey sign-in assertion");
    c = await challenge(token);
    const other = softPasskey();
    expect((await post({ ...createBody(other, c), public_key: key.publicKey.toString("base64url") })).body.message).toContain("signature does not match");

    // Someone else's challenge.
    const stranger = await h.privyToken("did:privy:stranger");
    c = await challenge(stranger);
    expect((await post(createBody(key, c))).body.message).toContain("unknown, used or expired");

    c = await challenge(token);
    expect((await post(createBody(key, c, {}, "0"))).body.code).toBe("invalid_request");
    expect(h.registry.wallets.size).toBe(0);
  });

  it("gives one wallet per person, and none to an account that already linked Freighter", async () => {
    const token = await h.privyToken("did:privy:ngozi03");
    await createWallet(token, softPasskey());
    const again = await call("POST", "/v1/passkey-wallet", token, createBody(softPasskey(), await challenge(token)));
    expect(again.body.code).toBe("identity_conflict");

    const freighter = await h.privyToken("did:privy:ngozi04");
    const linked = await h.app.inject({ method: "POST", url: "/v1/me/sign-in-methods", headers: bearer(freighter), payload: { token: await h.stellarToken(Keypair.random()) } });
    expect(linked.statusCode).toBe(200);
    expect((await call("POST", "/v1/passkey-wallet", freighter, createBody(softPasskey(), await challenge(freighter)))).body.code).toBe("identity_conflict");
    expect(h.registry.wallets.size).toBe(1);
  });

  it("lets the person try again when the deploy fails", async () => {
    const token = await h.privyToken("did:privy:ngozi05");
    h.registry.failDeploy = true;
    const failed = await call("POST", "/v1/passkey-wallet", token, createBody(softPasskey(), await challenge(token)));
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe("chain_unavailable");
    h.registry.failDeploy = false;
    await createWallet(token, softPasskey());
  });

  it("accepts an invite with a passkey signature, the relayer paying the fee", async () => {
    const token = await h.privyToken("did:privy:ngozi06");
    const key = softPasskey();
    const wallet = await createWallet(token, key);
    const payeeId = h.registry.seedPayee(wallet.contract_id, null);

    const accept = await call<TxBody>("POST", `/v1/payees/${payeeId}/accept`, token, { naira_bps: 0, usdc_wallet: wallet.contract_id });
    expect(accept.status).toBe(201);
    expect(accept.body).toMatchObject({ kind: "accept_invite", source: wallet.contract_id, sign_with: "auth_entries", status: "prepared" });
    const prepared = TransactionBuilder.fromXDR(accept.body.xdr, Networks.TESTNET);
    expect("source" in prepared && prepared.source).toBe(h.registry.relayer.publicKey());

    // A whole envelope is refused for a passkey transaction, and so are unsigned or altered entries.
    expect((await call("POST", `/v1/transactions/${accept.body.id}/submit`, token, { envelope: accept.body.xdr })).body.code).toBe("invalid_request");
    const auth = await signAuth(accept.body, wallet, key);
    const unsigned = (() => {
      const op = "operations" in prepared ? prepared.operations[0] : undefined;
      return op?.type === "invokeHostFunction" ? (op.auth ?? []).map((e) => e.toXDR("base64")) : [];
    })();
    expect((await call("POST", `/v1/transactions/${accept.body.id}/submit`, token, { auth: unsigned })).body.code).toBe("transaction_mismatch");
    const altered = xdr.SorobanAuthorizationEntry.fromXDR(auth[0] ?? "", "base64");
    const alteredAuth = addressAuth(altered);
    if (!alteredAuth) throw new Error("expected address credentials");
    const longer = withAuthSignature(altered, { signatureExpirationLedger: alteredAuth.credentials.signatureExpirationLedger + 1_000 });
    expect((await call("POST", `/v1/transactions/${accept.body.id}/submit`, token, { auth: [longer.toXDR("base64")] })).body.code).toBe("transaction_mismatch");
    // The same signature moved into the other credentials form is refused too.
    const downgraded = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(alteredAuth.credentials),
      rootInvocation: altered.rootInvocation,
    });
    expect((await call("POST", `/v1/transactions/${accept.body.id}/submit`, token, { auth: [downgraded.toXDR("base64")] })).body.code).toBe("transaction_mismatch");

    const sent = await call<TxBody>("POST", `/v1/transactions/${accept.body.id}/submit`, token, { auth });
    expect(sent.status).toBe(200);
    expect(sent.body.status).toBe("succeeded");
    expect(sent.body.hash).not.toBe(accept.body.hash);
    expect(h.registry.payees.get(payeeId)).toMatchObject({ accepted: true, active: true });
    expect(h.registry.destinations.get(payeeId)).toMatchObject({ nairaBps: 0, usdcWallet: wallet.contract_id });

    // Sending again changes nothing.
    expect((await call<TxBody>("POST", `/v1/transactions/${accept.body.id}/submit`, token, { auth })).body.status).toBe("succeeded");
  });

  it("lets a business signed in by email run payroll from its passkey wallet", async () => {
    const token = await h.privyToken("did:privy:bisi07");
    expect((await call("PUT", "/v1/organization/kind", token, { kind: "business" })).status).toBe(200);
    const key = softPasskey();
    const wallet = await createWallet(token, key);
    expect((await call<{ account: string }>("GET", "/v1/treasury", token)).body.account).toBe(wallet.contract_id);
    const owner = Keypair.random();
    const invite = await call<TxBody>("POST", "/v1/payees", token, { owner: owner.publicKey(), kind: "human" });
    expect(invite.body).toMatchObject({ kind: "invite_payee", source: wallet.contract_id, sign_with: "auth_entries" });
    const sent = await call<TxBody>("POST", `/v1/transactions/${invite.body.id}/submit`, token, { auth: await signAuth(invite.body, wallet, key) });
    expect(sent.body.status, JSON.stringify(sent.body)).toBe("succeeded");
    expect(h.registry.payees.get(sent.body.payee_id as number)).toMatchObject({ employer: wallet.contract_id, owner: owner.publicKey() });
  });

  it("caps the relayer's spend for everyone: wallets per IP, a fee cap per deploy, and a daily total", async () => {
    // Each deploy reserves 150 XLM (walletDeployMaxFeeStroops); each sponsored call here costs at most 100 stroops.
    const limited = await harness({ relayer: { walletsPerIpDaily: 1, totalDailyStroops: 1_500_000_000n + 150n } });
    try {
      const at = async <T = Record<string, unknown>>(method: "GET" | "POST" | "PUT", path: string, token: string, payload?: unknown) => {
        const res = await limited.app.inject({ method, url: path, headers: bearer(token), ...(payload === undefined ? {} : { payload: payload as object }) });
        return { status: res.statusCode, body: res.json<T & { code?: string; message?: string }>() };
      };
      const make = async (who: string) => {
        const token = await limited.privyToken(who);
        const key = softPasskey();
        const c = (await at<{ challenge: string }>("POST", "/v1/passkey-wallet/challenge", token)).body.challenge;
        return { token, key, res: await at<WalletBody>("POST", "/v1/passkey-wallet", token, createBody(key, c)) };
      };

      // A deploy whose fee is above the cap is refused before anything is sent, and its reservation is given back.
      limited.registry.deployFee = 2_000_000_000n;
      const tooDear = await make("did:privy:cap01");
      expect(tooDear.res.status).toBe(503);
      expect(tooDear.res.body).toMatchObject({ code: "network_fee_too_high", message: expect.stringContaining("200 XLM") as unknown });
      expect((await limited.db.query("select 1 from relayer_fees")).rowCount).toBe(0);
      limited.registry.deployFee = 1_230_000_000n;

      const first = await make("did:privy:cap01");
      expect(first.res.status).toBe(201);
      // One wallet per IP per day: a second account from the same network waits, and keeps nothing half-made.
      const second = await make("did:privy:cap02");
      expect(second.res.status).toBe(429);
      expect(second.res.body.code).toBe("rate_limited");
      expect((await limited.db.query("select 1 from passkey_wallets where status <> 'ready'")).rowCount).toBe(0);

      // The daily total covers sponsored calls too: 150 stroops left, so one call of up to 100, not two.
      const wallet = first.res.body;
      const send = async () => {
        const payeeId = limited.registry.seedPayee(wallet.contract_id, null);
        const prepared = await at<TxBody>("POST", `/v1/payees/${payeeId}/accept`, first.token, { naira_bps: 0, usdc_wallet: wallet.contract_id });
        return at<TxBody>("POST", `/v1/transactions/${prepared.body.id}/submit`, first.token, { auth: await signAuth(prepared.body, wallet, first.key) });
      };
      expect((await send()).body.status).toBe("succeeded");
      const over = await send();
      expect(over.status).toBe(429);
      expect(over.body).toMatchObject({ code: "relayer_budget_exceeded", message: expect.stringContaining("for everyone") as unknown });
    } finally {
      await limited.close();
    }
  });

  it("limits what the relayer pays per person: calls per minute and a daily fee budget", async () => {
    const limited = await harness({ relayer: { perUserDailyStroops: 250n }, limits: { prepare: 4 } });
    try {
      const at = async <T = Record<string, unknown>>(method: "GET" | "POST" | "PUT", path: string, token: string, payload?: unknown) => {
        const res = await limited.app.inject({ method, url: path, headers: bearer(token), ...(payload === undefined ? {} : { payload: payload as object }) });
        return { status: res.statusCode, body: res.json<T & { code?: string }>() };
      };
      const token = await limited.privyToken("did:privy:budget01");
      const key = softPasskey();
      const c = (await at<{ challenge: string }>("POST", "/v1/passkey-wallet/challenge", token)).body.challenge;
      const wallet = (await at<WalletBody>("POST", "/v1/passkey-wallet", token, createBody(key, c))).body;
      const accept = async () => {
        const payeeId = limited.registry.seedPayee(wallet.contract_id, null);
        const prepared = await at<TxBody>("POST", `/v1/payees/${payeeId}/accept`, token, { naira_bps: 0, usdc_wallet: wallet.contract_id });
        expect(prepared.status).toBe(201);
        return prepared.body;
      };
      const send = async (tx: TxBody) => at<TxBody>("POST", `/v1/transactions/${tx.id}/submit`, token, { auth: await signAuth(tx, wallet, key) });

      // Each sponsored send here costs at most 100 stroops; the budget is 250 a day.
      expect((await send(await accept())).body.status).toBe("succeeded");
      expect((await send(await accept())).body.status).toBe("succeeded");
      const third = await accept();
      const sentBefore = limited.registry.submitted.length;
      const refused = await send(third);
      expect(refused.status).toBe(429);
      expect(refused.body.code).toBe("relayer_budget_exceeded");
      // Nothing went out, and the transaction can be sent once the budget allows.
      expect(limited.registry.submitted).toHaveLength(sentBefore);
      expect((await at<TxBody>("GET", `/v1/transactions/${third.id}`, token)).body.status).toBe("prepared");
      await limited.db.query("update relayer_fees set created_at = now() - interval '25 hours'");
      expect((await send(third)).body.status).toBe("succeeded");

      // Four transactions prepared this minute: the fifth is refused.
      expect((await at("PUT", "/v1/passkey-wallet/limit", token, { daily_limit_usdc: "10" })).status).toBe(201);
      const over = await at("PUT", "/v1/passkey-wallet/limit", token, { daily_limit_usdc: "10" });
      expect(over.status).toBe(429);
      expect(over.body.code).toBe("rate_limited");
    } finally {
      await limited.close();
    }
  });

  it("connects a wallet made for an earlier registry with one passkey approval", async () => {
    const token = await h.privyToken("did:privy:oldwallet01");
    const key = softPasskey();
    const made = await createWallet(token, key);
    const OLD = "CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL";
    h.registry.oldRegistry(made.contract_id, OLD);
    await h.db.query("update passkey_wallets set rules = jsonb_set(rules, '{registry}', $1::jsonb)", [JSON.stringify(OLD)]);

    const before = await call<WalletBody & { registry_current: boolean }>("GET", "/v1/passkey-wallet", token);
    expect(before.body).toMatchObject({ registry_current: false, rules: { registry: OLD } });
    // As on the payees page: the wallet's rules refuse the current registry before anything is signed.
    const payeeId = h.registry.seedPayee(made.contract_id, null);
    const accept = await call<TxBody>("POST", `/v1/payees/${payeeId}/accept`, token, { naira_bps: 0, usdc_wallet: made.contract_id });
    await expect(signAuth(accept.body, before.body, key)).rejects.toThrow(/no rule for calls on/);

    const connect = await call<TxBody>("POST", "/v1/passkey-wallet/registry", token);
    expect(connect.status, JSON.stringify(connect.body)).toBe(201);
    expect(connect.body).toMatchObject({ kind: "connect_wallet_registry", source: made.contract_id, sign_with: "auth_entries" });
    const sent = await call<TxBody>("POST", `/v1/transactions/${connect.body.id}/submit`, token, { auth: await signAuth(connect.body, before.body, key) });
    expect(sent.body.status).toBe("succeeded");

    const after = await call<WalletBody & { registry_current: boolean }>("GET", "/v1/passkey-wallet", token);
    expect(after.body.registry_current).toBe(true);
    expect(after.body.rules.registry).not.toBe(OLD);
    expect(after.body.rules.payroll_rule).toBe(3);
    const again = await call<TxBody>("POST", `/v1/payees/${payeeId}/accept`, token, { naira_bps: 0, usdc_wallet: made.contract_id });
    const done = await call<TxBody>("POST", `/v1/transactions/${again.body.id}/submit`, token, { auth: await signAuth(again.body, after.body, key) });
    expect(done.body.status).toBe("succeeded");
    expect(h.registry.payees.get(payeeId)?.accepted).toBe(true);

    // Already current: nothing to connect.
    expect((await call("POST", "/v1/passkey-wallet/registry", token)).body.code).toBe("invalid_request");
  });

  it("lists the payees a passkey wallet owns", async () => {
    const token = await h.privyToken("did:privy:ownerlist01");
    const wallet = await createWallet(token, softPasskey());
    const id = h.registry.seedPayee(wallet.contract_id, null);
    const list = await call<{ data: { id: number; owner: string }[] }>("GET", "/v1/payees", token);
    expect(list.body.data.map((p) => p.id)).toEqual([id]);
    expect((await call("GET", `/v1/payees/${id}`, token)).status).toBe(200);
  });

  it("fails a call signed by a different passkey", async () => {
    const token = await h.privyToken("did:privy:ngozi07");
    const wallet = await createWallet(token, softPasskey());
    const payeeId = h.registry.seedPayee(wallet.contract_id, null);
    const accept = await call<TxBody>("POST", `/v1/payees/${payeeId}/accept`, token, { naira_bps: 0, usdc_wallet: wallet.contract_id });
    const sent = await call<TxBody>("POST", `/v1/transactions/${accept.body.id}/submit`, token, { auth: await signAuth(accept.body, wallet, softPasskey()) });
    expect(sent.body.status).toBe("failed");
    expect(h.registry.payees.get(payeeId)?.accepted).toBe(false);
  });

  it("refuses before the passkey signs when the network fee is above the relayer's per-call limit", async () => {
    const token = await h.privyToken("did:privy:ngozi09");
    await createWallet(token, softPasskey());
    h.registry.feeTooHigh = 1_070_000_000n;
    const refused = await call("PUT", "/v1/passkey-wallet/limit", token, { daily_limit_usdc: "10" });
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ code: "network_fee_too_high", message: expect.stringContaining("107 XLM") as unknown });
    h.registry.feeTooHigh = null;
    expect((await call("PUT", "/v1/passkey-wallet/limit", token, { daily_limit_usdc: "10" })).status).toBe(201);
  });

  it("funds a payout from the wallet: exactly its amount, to its deposit address, signed by the passkey", async () => {
    const token = await h.privyToken("did:privy:funder01");
    const key = softPasskey();
    const wallet = await createWallet(token, key);
    const quote = await call<{ id: string }>("POST", "/v1/quotes", token, { amount_ngn: "50000", bank_code: "058", account_number: "0123456789" });
    expect(quote.status).toBe(201);
    const payout = await call<{ id: string; funding: { deposit_address: string; amount: string } }>("POST", "/v1/payouts", token, { quote_id: quote.body.id, reference: "fund-from-wallet" });
    expect(payout.status).toBe(201);
    const units = parseUsdc(payout.body.funding.amount);
    h.registry.balances.set(wallet.contract_id, units);

    const prepared = await call<TxBody>("POST", `/v1/payouts/${payout.body.id}/fund`, token);
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(201);
    expect(prepared.body).toMatchObject({ kind: "fund_payout", source: wallet.contract_id, sign_with: "auth_entries", fee_bump: false });
    const sent = await call<TxBody>("POST", `/v1/transactions/${prepared.body.id}/submit`, token, { auth: await signAuth(prepared.body, wallet, key) });
    expect(sent.body.status).toBe("succeeded");
    expect(h.registry.transfers).toEqual([{ from: wallet.contract_id, to: payout.body.funding.deposit_address, amount: units }]);

    // Another organization's payout is not found, and a stranger without a wallet is told so.
    const stranger = await h.privyToken("did:privy:funder02");
    expect((await call("POST", `/v1/payouts/${payout.body.id}/fund`, stranger)).body.code).toBe("not_found");
  });

  it("changes the wallet's own daily limit with the owner passkey", async () => {
    const token = await h.privyToken("did:privy:ngozi08");
    const key = softPasskey();
    const wallet = await createWallet(token, key);
    const prepared = await call<TxBody>("PUT", "/v1/passkey-wallet/limit", token, { daily_limit_usdc: "500.5" });
    expect(prepared.status).toBe(201);
    expect(prepared.body).toMatchObject({ kind: "set_wallet_limit", source: wallet.contract_id, sign_with: "auth_entries" });
    const sent = await call<TxBody>("POST", `/v1/transactions/${prepared.body.id}/submit`, token, { auth: await signAuth(prepared.body, wallet, key) });
    expect(sent.body.status).toBe("succeeded");
    expect((await call<WalletBody>("GET", "/v1/passkey-wallet", token)).body.spending_limit?.usdc).toBe("500.5000000");

    const none = await h.privyToken("did:privy:nowallet");
    expect((await call("PUT", "/v1/passkey-wallet/limit", none, { daily_limit_usdc: "10" })).body.code).toBe("not_found");
    expect((await call("GET", "/v1/passkey-wallet", none)).body.code).toBe("not_found");
  });

  it("names the spending limit when the wallet's policy refuses a transfer", () => {
    expect(failureCode(3221)).toBe("over_wallet_limit");
    expect(refusedError(new ContractRefused("HostError: Error(Contract, #3221)", 3221))).toMatchObject({ code: "over_wallet_limit" });
  });
});

describe.skipIf(!url)("passkey wallets switched off", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness({ passkey: false });
  });
  afterAll(() => h.close());

  it("leaves the routes out and says so", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/auth/methods" })).json()).toMatchObject({ passkey_wallet: false });
    const token = await h.privyToken("did:privy:off");
    expect((await h.app.inject({ method: "POST", url: "/v1/passkey-wallet/challenge", headers: bearer(token) })).statusCode).toBe(404);
  });
});
