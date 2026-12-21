import { afterAll, describe, expect, it } from "vitest";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { AnchorClient, AnchorError, parsePayout, parseQuote, retryAfterSeconds } from "../src/anchor.js";
import { fromAnchor } from "../src/payouts.js";
import { ANCHOR_HOME, ANCHOR_URL, FakeAnchor, USDC_ASSET } from "./fake-anchor.js";

describe("AnchorClient", () => {
  const fake = new FakeAnchor();
  afterAll(() => fake.app.close());
  const client = (anchorSigningKey: string, fetchImpl: typeof fetch = fake.fetch) =>
    new AnchorClient({
      baseUrl: ANCHOR_URL,
      key: Keypair.random(),
      networkPassphrase: Networks.TESTNET,
      anchorSigningKey,
      homeDomain: ANCHOR_HOME,
      usdcAsset: USDC_ASSET,
      fetch: fetchImpl,
    });

  it("refuses to sign a challenge that the anchor's key did not sign", async () => {
    const impostor = client(Keypair.random().publicKey());
    await expect(impostor.getPayout("po_x")).rejects.toMatchObject({ code: "bad_challenge" });
  });

  it("shares one sign-in between concurrent requests", async () => {
    fake.reset();
    const c = client(fake.signingKey.publicKey());
    await Promise.all(Array.from({ length: 5 }, () => c.createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" })));
    expect(fake.calls.filter((x) => x === "POST /auth")).toHaveLength(1);
  });

  it("reads the anchor's identity lazily, so it can start while the anchor is down, and tries again after a failure", async () => {
    fake.reset();
    let calls = 0;
    let up = false;
    const lazy = new AnchorClient({
      baseUrl: ANCHOR_URL,
      key: Keypair.random(),
      networkPassphrase: Networks.TESTNET,
      discover: () => {
        calls++;
        return up ? Promise.resolve({ signingKey: fake.signingKey.publicKey(), homeDomain: ANCHOR_HOME }) : Promise.reject(new Error("connection refused"));
      },
      usdcAsset: USDC_ASSET,
      fetch: fake.fetch,
    });
    expect(calls).toBe(0);
    const error = await lazy.createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "anchor_unavailable", status: 0 });
    expect((error as AnchorError).transient).toBe(true);
    up = true;
    await expect(lazy.createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" })).resolves.toMatchObject({ amountKobo: 5_000_000n });
    await lazy.createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" });
    expect(calls).toBe(2);
  });

  it("signs its price requests, so the anchor counts them as the API client's and not per address", async () => {
    fake.reset();
    const seen: (string | null)[] = [];
    const recording: typeof fetch = (input, init) => {
      if (String(input).includes("/sep38/price")) seen.push(new Headers(init?.headers).get("authorization"));
      return fake.fetch(input, init);
    };
    const c = client(fake.signingKey.publicKey(), recording);
    await c.indicativePrice(5_000_000n);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^Bearer /);
  });

  it("treats the anchor's 429 as busy: transient, with its Retry-After, answered as 503 anchor_busy", async () => {
    fake.reset();
    const busy: typeof fetch = (input, init) =>
      String(input).includes("/auth")
        ? fake.fetch(input, init)
        : Promise.resolve(new Response(JSON.stringify({ error: "too many requests", code: "rate_limited" }), { status: 429, headers: { "retry-after": "17" } }));
    const error = await client(fake.signingKey.publicKey(), busy)
      .createQuote({ amountKobo: 5_000_000n, bankCode: "058", accountNumber: "0123456789" })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 429, code: "rate_limited", retryAfterSeconds: 17 });
    expect((error as AnchorError).transient).toBe(true);
    expect(fromAnchor(error)).toMatchObject({ code: "anchor_busy", status: 503, retryAfterSeconds: 17 });
    expect(fromAnchor(new AnchorError(429, "rate_limited", "busy"))).toMatchObject({ code: "anchor_busy", retryAfterSeconds: 30 });
  });

  it("reads Retry-After as seconds or a date, within 1 to 3600 seconds", () => {
    const now = Date.parse("2026-12-21T12:00:00Z");
    expect(retryAfterSeconds("12", now)).toBe(12);
    expect(retryAfterSeconds("0", now)).toBe(1);
    expect(retryAfterSeconds("999999", now)).toBe(3600);
    expect(retryAfterSeconds("Mon, 21 Dec 2026 12:00:40 GMT", now)).toBe(40);
    expect(retryAfterSeconds("soon", now)).toBeNull();
    expect(retryAfterSeconds(null, now)).toBeNull();
  });

  it("reports an unreachable anchor as transient", async () => {
    const down = client(fake.signingKey.publicKey(), () => Promise.reject(new TypeError("fetch failed")));
    const error = await down.getPayout("po_x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AnchorError);
    expect((error as AnchorError).transient).toBe(true);
  });
});

describe("anchor response checks", () => {
  const goodQuote = () => ({
    id: "qt_1",
    expires_at: "2026-12-15T10:05:00Z",
    sell_amount: "36.3324439",
    buy_amount: "50000.00",
    fee: { total: "0.1807585" },
    payline_bank: { code: "058", name: "GTBank", account_number: "******6789", account_name: "ADA OKAFOR" },
    payline_rates: { executed_rate: "1383.0613830", reference_rate: "1397.0317000", reference_date: "2026-12-14", gap_bps: 100 },
  });

  it("reads a well-formed quote exactly", () => {
    const q = parseQuote(goodQuote());
    expect(q).toMatchObject({ totalUsdc: 363_324_439n, feeUsdc: 1_807_585n, payUsdc: 361_516_854n, amountKobo: 5_000_000n, gapBps: 100 });
  });

  it("refuses quotes with missing, malformed or impossible fields", () => {
    const cases: [string, (q: ReturnType<typeof goodQuote>) => unknown][] = [
      ["no id", (q) => ({ ...q, id: "" })],
      ["amount with too many decimals", (q) => ({ ...q, sell_amount: "36.33244391" })],
      ["fee above total", (q) => ({ ...q, fee: { total: "40" } })],
      ["bad date", (q) => ({ ...q, expires_at: "soon" })],
      ["fractional gap", (q) => ({ ...q, payline_rates: { ...q.payline_rates, gap_bps: 1.5 } })],
      ["no bank", (q) => ({ ...q, payline_bank: null })],
    ];
    for (const [, mutate] of cases) expect(() => parseQuote(mutate(goodQuote()))).toThrow(AnchorError);
  });

  it("refuses a payout with an unknown status", () => {
    const fake = new FakeAnchor();
    const body = fake.body({
      id: "po_1",
      account: "G",
      quote_id: "qt_1",
      reference: "r",
      status: "awaiting_funds",
      refund_to: null,
      deposit_tx: null,
      receipt_tx: null,
      refund_tx: null,
      bank_status: null,
      transfer_id: null,
      bank_reference: null,
      failure: null,
      expected_payer: null,
      expected_tx: null,
    });
    expect(() => parsePayout({ ...body, funding: { ...body.funding, funds_deadline: "2026-12-15T10:05:00Z" } })).not.toThrow();
    expect(() => parsePayout({ ...body, status: "lost", funding: { ...body.funding, funds_deadline: "2026-12-15T10:05:00Z" } })).toThrow(/unknown status/);
  });
});
