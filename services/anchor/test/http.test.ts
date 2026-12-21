import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Horizon, Keypair, Networks, NotFoundError, TransactionBuilder } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import type { Bank, BankRail, ResolvedAccount, TransferResult } from "@payline/bank-rail";
import { parseUnits, type ReferenceRate } from "@payline/shared";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { buildServer } from "../src/http/server.js";
import { Sep10 } from "@payline/stellar";
import { claimChallenge } from "../src/http/challenges.js";
import { QuoteService } from "../src/quotes.js";
import { RateLimiter } from "../src/http/limits.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = `stellar:USDC:${USDC_ISSUER}`;
const BASE = "http://anchor.test";
const signingKey = Keypair.random();
const anchor = Keypair.random().publicKey();
const alice = Keypair.random();
const bob = Keypair.random();
/** Signs in with SEP-10 like anyone can, but is not one of Payline's API clients. */
const carol = Keypair.random();

class FixedRail implements BankRail {
  readonly provider = "fixed";
  readonly canQueryStatus = false;
  listBanks(): Promise<readonly Bank[]> {
    return Promise.resolve([{ code: "058", name: "GTBank" }]);
  }
  resolveAccount(bankCode: string, accountNumber: string): Promise<ResolvedAccount> {
    return Promise.resolve({ bankCode, accountNumber, accountName: "ADA OKAFOR" });
  }
  sendTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
  getTransfer(): Promise<TransferResult> {
    return Promise.reject(new Error("not used"));
  }
}

const rate: ReferenceRate = {
  rate: parseUnits("1397.0317", 7),
  rateDate: "2026-12-14",
  rateDateNumber: 20261214,
  sourceUrl: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
  sourceSha256: "ab".repeat(32),
  fetchedAt: "2026-12-15T09:00:00Z",
};

/** Accounts in these tests do not exist on-chain, so SEP-10 checks the master key. */
const horizon = {
  loadAccount: () => Promise.reject(new NotFoundError("not found", {})),
} as unknown as Horizon.Server;

describe.skipIf(!url)("anchor HTTP", () => {
  let db: Db;
  let app: FastifyInstance;
  let serverOptions: Parameters<typeof buildServer>[0];

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
    const quotes = new QuoteService({
      db,
      rail: new FixedRail(),
      referenceRate: () => Promise.resolve(rate),
      bankRefSecret: "k".repeat(32),
      anchorAccount: anchor,
      spreadBps: 100,
      feeBps: 50,
      quoteTtlSeconds: 300,
    });
    const sep10 = new Sep10({
      claim: claimChallenge(db),
      horizon,
      signingKey,
      jwtSecret: "j".repeat(32),
      homeDomain: "anchor.test",
      webAuthDomain: "anchor.test",
      issuer: `${BASE}/auth`,
      networkPassphrase: Networks.TESTNET,
    });
    serverOptions = {
      db,
      quotes,
      sep10,
      referenceRate: () => Promise.resolve(rate),
      usdcIssuer: USDC_ISSUER,
      signingKey: signingKey.publicKey(),
      anchorAccount: anchor,
      networkPassphrase: Networks.TESTNET,
      baseUrl: BASE,
      spreadBps: 100,
      feeBps: 50,
      // Alice and Bob stand for two Payline API deployments; Carol is any wallet.
      apiClients: [alice.publicKey(), bob.publicKey()],
    };
    app = buildServer(serverOptions);
  });
  afterAll(async () => {
    await app.close();
    await db.end();
  });
  beforeEach(async () => {
    await db.query("truncate payroll_legs, bank_account_access, bank_accounts, deposits, payouts, quotes, chain_ops, cursors, sep10_challenges, name_check_counts restart identity cascade");
  });

  async function signedChallenge(who: Keypair, signer: Keypair = who, server: FastifyInstance = app): Promise<string> {
    const res = await server.inject({ method: "GET", url: `/auth?account=${who.publicKey()}` });
    expect(res.statusCode).toBe(200);
    const { transaction, network_passphrase } = res.json<{ transaction: string; network_passphrase: string }>();
    expect(network_passphrase).toBe(Networks.TESTNET);
    const tx = TransactionBuilder.fromXDR(transaction, Networks.TESTNET);
    tx.sign(signer);
    return tx.toXDR();
  }

  async function login(who: Keypair, server: FastifyInstance = app): Promise<string> {
    const res = await server.inject({ method: "POST", url: "/auth", payload: { transaction: await signedChallenge(who, who, server) } });
    expect(res.statusCode).toBe(200);
    return res.json<{ token: string }>().token;
  }

  const quoteRequest = {
    sell_asset: USDC,
    buy_asset: "iso4217:NGN",
    buy_amount: "50000",
    context: "sep31",
    payline_bank_code: "058",
    payline_account_number: "0123456789",
  };

  it("publishes stellar.toml with the signing key and endpoints", async () => {
    const res = await app.inject({ method: "GET", url: "/.well-known/stellar.toml" });
    expect(res.body).toContain(`SIGNING_KEY="${signingKey.publicKey()}"`);
    expect(res.body).toContain(`WEB_AUTH_ENDPOINT="${BASE}/auth"`);
    expect(res.body).toContain(`ANCHOR_QUOTE_SERVER="${BASE}/sep38"`);
    expect(res.body).toContain(`NETWORK_PASSPHRASE="${Networks.TESTNET}"`);
  });

  describe("SEP-10", () => {
    it("issues a token for a correctly signed challenge, once", async () => {
      const signed = await signedChallenge(alice);
      const first = await app.inject({ method: "POST", url: "/auth", payload: { transaction: signed } });
      expect(first.statusCode).toBe(200);
      const token = first.json<{ token: string }>().token;
      const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
      expect(claims["sub"]).toBe(alice.publicKey());
      expect(claims["iss"]).toBe(`${BASE}/auth`);
      const replay = await app.inject({ method: "POST", url: "/auth", payload: { transaction: signed } });
      expect(replay.statusCode).toBe(400);
      expect(replay.json<{ error: string }>().error).toContain("already been used");
    });

    it("refuses a challenge signed by someone else", async () => {
      const res = await app.inject({ method: "POST", url: "/auth", payload: { transaction: await signedChallenge(alice, bob) } });
      expect(res.statusCode).toBe(400);
    });

    it("refuses bad account ids and tampered challenges", async () => {
      expect((await app.inject({ method: "GET", url: "/auth?account=GBAD" })).statusCode).toBe(400);
      const res = await app.inject({ method: "POST", url: "/auth", payload: { transaction: "AAAA" } });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    });
  });

  describe("SEP-38", () => {
    it("lists the USDC to NGN pair with bank delivery", async () => {
      const res = await app.inject({ method: "GET", url: "/sep38/info" });
      expect(res.json()).toMatchObject({ assets: [{ asset: USDC }, { asset: "iso4217:NGN", buy_delivery_methods: [{ name: "bank_account" }] }] });
    });

    it("prices a fixed naira amount with the fee as its own line", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/sep38/price?sell_asset=${encodeURIComponent(USDC)}&buy_asset=iso4217:NGN&buy_amount=50000&context=sep31`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        sell_amount: "36.3324439",
        buy_amount: "50000.00",
        fee: { total: "0.1807585", asset: USDC },
        price: "0.000723033708",
        total_price: "0.000726648878",
      });
    });

    it("prices a fixed USDC amount with the fee inside it", async () => {
      const sell = await app.inject({
        method: "GET",
        url: `/sep38/price?sell_asset=${encodeURIComponent(USDC)}&buy_asset=iso4217:NGN&sell_amount=10&context=sep31`,
      });
      expect(sell.statusCode).toBe(200);
      const body = sell.json<{ sell_amount: string; buy_amount: string; fee: { total: string } }>();
      expect(body.sell_amount).toBe("10.0000000");
      expect(Number(body.buy_amount)).toBeGreaterThan(0);
      expect(Number(body.fee.total)).toBeGreaterThan(0);
      const both = await app.inject({
        method: "GET",
        url: `/sep38/price?sell_asset=${encodeURIComponent(USDC)}&buy_asset=iso4217:NGN&sell_amount=10&buy_amount=100&context=sep31`,
      });
      expect(both.statusCode).toBe(400);
      const ngnSell = await app.inject({ method: "GET", url: "/sep38/prices?sell_asset=iso4217:NGN&sell_amount=100" });
      expect(ngnSell.json()).toEqual({ buy_assets: [] });
    });

    it("explains unsupported requests", async () => {
      const pair = await app.inject({ method: "GET", url: "/sep38/price?sell_asset=iso4217:NGN&buy_asset=iso4217:USD&buy_amount=1&context=sep31" });
      expect(pair.json()).toMatchObject({ code: "unsupported_pair" });
      const prices = await app.inject({ method: "GET", url: `/sep38/prices?sell_asset=${encodeURIComponent(USDC)}&sell_amount=10` });
      expect(prices.json()).toMatchObject({ buy_assets: [{ asset: "iso4217:NGN", decimals: 2 }] });
    });

    it("needs a token for a firm quote, and keeps quotes private to their account", async () => {
      expect((await app.inject({ method: "POST", url: "/sep38/quote", payload: quoteRequest })).statusCode).toBe(403);

      const token = await login(alice);
      const created = await app.inject({ method: "POST", url: "/sep38/quote", payload: quoteRequest, headers: { authorization: `Bearer ${token}` } });
      expect(created.statusCode).toBe(201);
      const quote = created.json<{ id: string }>();
      expect(quote).toMatchObject({
        sell_amount: "36.3324439",
        buy_amount: "50000.00",
        payline_bank: { code: "058", name: "GTBank", account_number: "******6789", account_name: "ADA OKAFOR" },
        payline_rates: { reference_rate: "1397.0317000", reference_date: "2026-12-14", gap_bps: 100, fee_bps: 50 },
      });

      const own = await app.inject({ method: "GET", url: `/sep38/quote/${quote.id}`, headers: { authorization: `Bearer ${token}` } });
      expect(own.statusCode).toBe(200);
      const bobToken = await login(bob);
      const other = await app.inject({ method: "GET", url: `/sep38/quote/${quote.id}`, headers: { authorization: `Bearer ${bobToken}` } });
      expect(other.statusCode).toBe(404);
    });

    it("validates bank details before calling the bank", async () => {
      const token = await login(alice);
      const res = await app.inject({
        method: "POST",
        url: "/sep38/quote",
        payload: { ...quoteRequest, payline_account_number: "12345" },
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("payouts", () => {
    it("gives a deposit address, repeats idempotently, and hides other accounts' payouts", async () => {
      const token = await login(alice);
      const auth = { authorization: `Bearer ${token}` };
      const quote = (await app.inject({ method: "POST", url: "/sep38/quote", payload: quoteRequest, headers: auth })).json<{ id: string }>();
      const body = { quote_id: quote.id, reference: "invoice-1", refund_to: alice.publicKey() };

      const first = await app.inject({ method: "POST", url: "/payouts", payload: body, headers: auth });
      expect(first.statusCode).toBe(201);
      const payout = first.json<{ id: string; funding: { deposit_address: string; amount: string } }>();
      expect(payout.funding.deposit_address).toMatch(/^M[A-Z2-7]{68}$/);
      expect(payout.funding.amount).toBe("36.3324439");
      expect(payout).toMatchObject({ status: "awaiting_funds", amount_ngn: "50000.00", refund_to: alice.publicKey() });

      const again = await app.inject({ method: "POST", url: "/payouts", payload: body, headers: auth });
      expect(again.json<{ id: string }>().id).toBe(payout.id);

      const bobAuth = { authorization: `Bearer ${await login(bob)}` };
      const steal = await app.inject({ method: "POST", url: "/payouts", payload: { ...body, reference: "mine" }, headers: bobAuth });
      expect(steal.statusCode).toBe(404);
      const peek = await app.inject({ method: "GET", url: `/payouts/${payout.id}`, headers: bobAuth });
      expect(peek.statusCode).toBe(404);
      const own = await app.inject({ method: "GET", url: `/payouts/${payout.id}`, headers: auth });
      expect(own.statusCode).toBe(200);
    });

    it("lets only the owner name the paying wallet for an x402 transfer, and clear it", async () => {
      const auth = { authorization: `Bearer ${await login(alice)}` };
      const quote = (await app.inject({ method: "POST", url: "/sep38/quote", payload: quoteRequest, headers: auth })).json<{ id: string }>();
      const payout = (
        await app.inject({ method: "POST", url: "/payouts", payload: { quote_id: quote.id, reference: "x402-1" }, headers: auth })
      ).json<{ id: string }>();
      const payer = Keypair.random().publicKey();
      const url = `/payouts/${payout.id}/payer`;

      const bobAuth = { authorization: `Bearer ${await login(bob)}` };
      expect((await app.inject({ method: "PUT", url, payload: { payer }, headers: bobAuth })).statusCode).toBe(404);
      expect((await app.inject({ method: "PUT", url, payload: { payer: "not-a-wallet" }, headers: auth })).statusCode).toBe(400);

      const armed = await app.inject({ method: "PUT", url, payload: { payer }, headers: auth });
      expect(armed.statusCode).toBe(200);
      expect(armed.json<{ funding: { expected_payer: string } }>().funding.expected_payer).toBe(payer);
      const other = await app.inject({ method: "PUT", url, payload: { payer: Keypair.random().publicKey() }, headers: auth });
      expect(other.json()).toMatchObject({ code: "payer_conflict" });
      expect(other.statusCode).toBe(409);

      const cleared = await app.inject({ method: "DELETE", url, headers: auth });
      expect(cleared.json<{ funding: { expected_payer: string | null } }>().funding.expected_payer).toBeNull();
    });
  });
  it("registers bank accounts, quotes payroll legs and records legs, each only for its own account", async () => {
    const token = await login(alice);
    const other = await login(bob);
    const auth = { authorization: `Bearer ${token}` };
    const registered = await app.inject({ method: "POST", url: "/bank-accounts", headers: auth, payload: { bank_code: "058", account_number: "0123456789" } });
    expect(registered.statusCode).toBe(200);
    const account = registered.json<{ bank_ref: string; account_number: string; account_name: string }>();
    expect(account.bank_ref).toMatch(/^[0-9a-f]{64}$/);
    expect(account.account_number).not.toContain("0123456789");
    expect(account.account_name).toBe("ADA OKAFOR");

    expect((await app.inject({ method: "GET", url: `/bank-accounts/${account.bank_ref}`, headers: auth })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/bank-accounts/${account.bank_ref}`, headers: { authorization: `Bearer ${other}` } })).statusCode).toBe(404);

    const quote = await app.inject({ method: "POST", url: "/payroll/quotes", headers: auth, payload: { sell_asset: USDC, sell_amount: "70", bank_ref: account.bank_ref } });
    expect(quote.statusCode).toBe(201);
    const q = quote.json<{ id: string; kind: string; sell_amount: string; buy_amount: string }>();
    expect(q).toMatchObject({ kind: "payroll", sell_amount: "70.0000000", buy_amount: "96814.29" });
    const strangerQuote = await app.inject({
      method: "POST",
      url: "/payroll/quotes",
      headers: { authorization: `Bearer ${other}` },
      payload: { sell_asset: USDC, sell_amount: "70", bank_ref: account.bank_ref },
    });
    expect(strangerQuote.json()).toMatchObject({ code: "unknown_bank_account" });

    const legs = await app.inject({ method: "POST", url: "/payroll/legs", headers: auth, payload: { run_id: "18446744073709551615", chunk: 0, legs: [{ payee_id: 3, quote_id: q.id }] } });
    expect(legs.statusCode).toBe(200);
    expect(legs.json()).toMatchObject({ legs: [{ run_id: "18446744073709551615", payee_id: 3, status: "awaiting_receipt" }] });
    const run = await app.inject({ method: "GET", url: "/payroll/runs/18446744073709551615", headers: auth });
    expect(run.json<{ legs: unknown[] }>().legs).toHaveLength(1);
    const theirs = await app.inject({ method: "GET", url: "/payroll/runs/18446744073709551615", headers: { authorization: `Bearer ${other}` } });
    expect(theirs.json<{ legs: unknown[] }>().legs).toHaveLength(0);
    const stolen = await app.inject({
      method: "POST",
      url: "/payroll/legs",
      headers: { authorization: `Bearer ${other}` },
      payload: { run_id: "7", chunk: 0, legs: [{ payee_id: 3, quote_id: q.id }] },
    });
    expect(stolen.statusCode).toBe(404);
  });

  describe("Payline's private routes and the bank lookup limits", () => {
    it("keeps /payouts, /bank-accounts, /payroll and the bank quote fields to the API's accounts", async () => {
      const auth = { authorization: `Bearer ${await login(carol)}` };
      const calls = [
        { method: "POST" as const, url: "/bank-accounts", payload: { bank_code: "058", account_number: "0123456789" } },
        { method: "GET" as const, url: `/bank-accounts/${"ab".repeat(32)}` },
        { method: "POST" as const, url: "/payroll/quotes", payload: { sell_asset: USDC, sell_amount: "70", bank_ref: "ab".repeat(32) } },
        { method: "POST" as const, url: "/payroll/legs", payload: { run_id: "1", chunk: 0, legs: [{ payee_id: 1, quote_id: "qt_x" }] } },
        { method: "GET" as const, url: "/payroll/runs/1" },
        { method: "POST" as const, url: "/payouts", payload: { quote_id: "qt_x", reference: "r1" } },
        { method: "GET" as const, url: "/payouts/po_x" },
        { method: "PUT" as const, url: "/payouts/po_x/payer", payload: { payer: carol.publicKey() } },
        { method: "DELETE" as const, url: "/payouts/po_x/payer" },
        { method: "POST" as const, url: "/sep38/quote", payload: quoteRequest },
      ];
      for (const call of calls) {
        const res = await app.inject({ ...call, headers: auth });
        expect(res.statusCode, `${call.method} ${call.url}`).toBe(403);
        expect(res.json()).toMatchObject({ code: "forbidden" });
      }
      // A plain SEP-38 quote (no bank fields) is open to any wallet.
      const plain: Record<string, string> = { ...quoteRequest };
      delete plain["payline_bank_code"];
      delete plain["payline_account_number"];
      expect((await app.inject({ method: "POST", url: "/sep38/quote", headers: auth, payload: plain })).statusCode).toBe(201);
    });

    it("limits bank lookups per account and per IP, and API clients get more room", async () => {
      const limited = buildServer({ ...serverOptions, limiter: new RateLimiter({ limits: { bank_api_client: 2, bank_ip: 4 } }) });
      try {
        const auth = { authorization: `Bearer ${await login(alice, limited)}` };
        const register = () => limited.inject({ method: "POST", url: "/bank-accounts", headers: auth, payload: { bank_code: "058", account_number: "0123456789" } });
        expect((await register()).statusCode).toBe(200);
        expect((await register()).statusCode).toBe(200);
        const third = await register();
        expect(third.statusCode).toBe(429);
        expect(third.json()).toMatchObject({ code: "rate_limited" });
        expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
        // Bob is another account, but the same IP has one lookup left this minute (Alice's refused one counted).
        const bobAuth = { authorization: `Bearer ${await login(bob, limited)}` };
        const bobRegister = () => limited.inject({ method: "POST", url: "/bank-accounts", headers: bobAuth, payload: { bank_code: "058", account_number: "0123456789" } });
        expect((await bobRegister()).statusCode).toBe(200);
        expect((await bobRegister()).statusCode).toBe(429);
      } finally {
        await limited.close();
      }
    });

    it("limits every route per IP", async () => {
      const limited = buildServer({ ...serverOptions, limiter: new RateLimiter({ limits: { general_ip: 2 } }) });
      try {
        expect((await limited.inject({ method: "GET", url: "/sep38/info" })).statusCode).toBe(200);
        expect((await limited.inject({ method: "GET", url: "/sep38/info" })).statusCode).toBe(200);
        expect((await limited.inject({ method: "GET", url: "/sep38/info" })).statusCode).toBe(429);
        expect((await limited.inject({ method: "GET", url: "/health" })).statusCode).toBe(200); // never limited
        expect((await limited.inject({ method: "GET", url: "/.well-known/stellar.toml" })).statusCode).toBe(200);
      } finally {
        await limited.close();
      }
    });

    it("lets browser wallets call the SEP routes from any origin, and nothing else", async () => {
      const preflight = await app.inject({ method: "OPTIONS", url: "/sep38/quote", headers: { origin: "https://wallet.example", "access-control-request-method": "POST" } });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers).toMatchObject({ "access-control-allow-origin": "*", "access-control-allow-headers": "Authorization, Content-Type" });
      expect((await app.inject({ method: "GET", url: "/sep38/info" })).headers["access-control-allow-origin"]).toBe("*");
      expect((await app.inject({ method: "GET", url: "/auth?account=nope" })).headers["access-control-allow-origin"]).toBe("*");

      const privatePreflight = await app.inject({ method: "OPTIONS", url: "/payouts", headers: { origin: "https://wallet.example" } });
      expect(privatePreflight.statusCode).toBe(404);
      expect(privatePreflight.headers["access-control-allow-origin"]).toBeUndefined();
      expect((await app.inject({ method: "GET", url: "/payouts/po_x" })).headers["access-control-allow-origin"]).toBeUndefined();
    });
  });
});
