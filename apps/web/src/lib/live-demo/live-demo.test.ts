import { describe, expect, it } from "vitest";
import type { Payout } from "@/lib/types";
import { maskAccount, readLiveDemoSettings } from "./config";
import { LiveDemoError, startLivePayout, usdcToStroops, type PayerDeps, type X402Http } from "./payer";
import { FixedWindowLimiter, oneAtATime } from "./rate-limit";
import { fromThisSite, visitorKey } from "./http";
import { checkToken, issueToken, tokenKey, TOKEN_TTL_MS } from "./token";
import { isFinished, liveSteps, problemText } from "./steps";

const SECRET = `S${"A".repeat(55)}`;
const BASE_ENV = {
  PAYLINE_API_URL: "https://api.payline.example/",
  LIVE_DEMO_PAYER_SECRET: SECRET,
  LIVE_DEMO_BANK_CODE: "058",
  LIVE_DEMO_ACCOUNT_NUMBER: "0123456789",
};

describe("readLiveDemoSettings", () => {
  it("is on with every setting present, with safe defaults", () => {
    const settings = readLiveDemoSettings(BASE_ENV);
    expect(settings).toEqual({
      enabled: true,
      config: { apiUrl: "https://api.payline.example", payerSecret: SECRET, bankCode: "058", accountNumber: "0123456789", minNgn: 1000, maxNgn: 2000, maxUsdc: "5", dailyCap: 50 },
    });
  });

  it("stays off, and says why, until the back end and wallet are set", () => {
    expect(readLiveDemoSettings({})).toMatchObject({ enabled: false, reason: "no_api" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_PAYER_SECRET: "" })).toMatchObject({ enabled: false, reason: "no_payer" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_ACCOUNT_NUMBER: undefined })).toMatchObject({ enabled: false, reason: "no_account" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_DISABLED: "1" })).toMatchObject({ enabled: false, reason: "disabled" });
  });

  it("refuses unsafe or malformed settings", () => {
    expect(readLiveDemoSettings({ ...BASE_ENV, PAYLINE_API_URL: "http://api.payline.example" })).toMatchObject({ reason: "no_api" });
    expect(readLiveDemoSettings({ ...BASE_ENV, PAYLINE_API_URL: "http://localhost:8788" })).toMatchObject({ enabled: true });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_PAYER_SECRET: "GABC" })).toMatchObject({ reason: "bad_config" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_ACCOUNT_NUMBER: "12345" })).toMatchObject({ reason: "bad_config" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_MAX_NGN: "60000" })).toMatchObject({ reason: "bad_config" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_MIN_NGN: "3000" })).toMatchObject({ reason: "bad_config" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_MAX_USDC: "five" })).toMatchObject({ reason: "bad_config" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_DAILY_CAP: "0" })).toMatchObject({ reason: "bad_config" });
    expect(readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_TOKEN_SECRET: "short" })).toMatchObject({ reason: "bad_config" });
  });

  it("never puts the secret in a reason", () => {
    const off = readLiveDemoSettings({ ...BASE_ENV, LIVE_DEMO_PAYER_SECRET: `${SECRET}X` });
    expect(JSON.stringify(off)).not.toContain(SECRET);
  });

  it("masks the account like the API does", () => {
    expect(maskAccount("0554772814")).toBe("******2814");
  });
});

describe("usdcToStroops", () => {
  it("uses USDC's 7 decimals in integer math", () => {
    expect(usdcToStroops("1.2345")).toBe(12_345_000n);
    expect(usdcToStroops("5")).toBe(50_000_000n);
    expect(usdcToStroops("0.0000001")).toBe(1n);
    expect(() => usdcToStroops("1.00000001")).toThrow(LiveDemoError);
  });
});

// ---- startLivePayout against a fake PayLine API and a fake wallet ----

const ANCHOR = `G${"B".repeat(55)}`;
const DEPOSIT = `M${"C".repeat(68)}`;

function payout(overrides: Partial<Payout> = {}): Payout {
  return {
    id: "po_01HZZZZZZZZZZZZZZZZZZZZZZZ",
    status: "awaiting_funds",
    quote_id: "qt_1",
    reference: "live-demo-x",
    amount_ngn: "1500.00",
    total_usdc: "1.0123456",
    funding: { mode: "deposit", deposit_address: DEPOSIT, asset: "USDC", amount: "1.0123456", funds_deadline: "2026-12-17T23:00:00Z" },
    refund_to: null,
    stellar_tx: null,
    receipt: null,
    refund_tx: null,
    bank_reference: null,
    bank_transfer_id: null,
    failure: null,
    x402: null,
    settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    created_at: "2026-12-17T22:50:00Z",
    updated_at: "2026-12-17T22:50:00Z",
    ...overrides,
  } as Payout;
}

interface Offer {
  network?: string;
  payTo?: string;
  amount?: string;
  total?: string;
}

function harness(offer: Offer = {}, afterPay: () => Response = () => Response.json(payout({ status: "funded", x402: { state: "settled", payer: "GPAYER", transaction: "tx-paid" } }), { status: 200, headers: { "payment-response": "ok" } })) {
  const calls: { headers: Record<string, string>; body: unknown }[] = [];
  let signed = 0;
  const total = offer.total ?? "1.0123456";
  const fetchFake = (async (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ headers, body: JSON.parse(String(init.body)) });
    if (headers["payment-signature"]) return afterPay();
    return Response.json({ quote: { total_usdc: total }, payout: payout({ total_usdc: total }) }, { status: 402 });
  }) as unknown as typeof fetch;
  const http: X402Http = {
    getPaymentRequiredResponse: () => ({ x402Version: 2, accepts: [{ scheme: "exact", network: offer.network ?? "stellar:testnet", payTo: offer.payTo ?? ANCHOR, amount: offer.amount ?? "10123456", asset: "USDC", maxTimeoutSeconds: 60, extra: {} }] }) as never,
    createPaymentPayload: async () => {
      signed += 1;
      return {} as never;
    },
    encodePaymentSignatureHeader: () => ({ "payment-signature": "signed" }),
    getPaymentSettleResponse: () => ({ success: true, transaction: "tx-paid", network: "stellar:testnet" }) as never,
  };
  const deps: PayerDeps = { apiUrl: "https://api.payline.example", payerAddress: "GPAYER", http, baseAccountOf: (address) => (address === DEPOSIT ? ANCHOR : "GOTHER"), fetch: fetchFake };
  return { deps, calls, signed: () => signed };
}

const REQUEST = { amountNgn: 1500, bankCode: "058", accountNumber: "0123456789", maxUsdc: "5", reference: "live-demo-1" };

describe("startLivePayout", () => {
  it("asks, checks, signs once and returns the payout with its payment", async () => {
    const h = harness();
    const started = await startLivePayout(h.deps, REQUEST);
    expect(h.signed()).toBe(1);
    expect(started.paymentTx).toBe("tx-paid");
    expect(started.payout.status).toBe("funded");
    expect(h.calls[0]?.body).toEqual({ amount_ngn: "1500", bank_code: "058", account_number: "0123456789", reference: "live-demo-1", refund_to: "GPAYER" });
    expect(h.calls[1]?.headers["payment-signature"]).toBe("signed");
  });

  it.each([
    ["a network other than testnet", { network: "stellar:pubnet" }, "wrong_network"],
    ["a recipient other than the payout's anchor", { payTo: "GOTHER" }, "wrong_recipient"],
    ["an amount other than the quote", { amount: "10123457" }, "wrong_amount"],
    ["a total over the wallet's cap", { total: "5.0000001", amount: "50000001" }, "over_wallet_cap"],
  ])("signs nothing for %s", async (_label, offer, code) => {
    const h = harness(offer);
    await expect(startLivePayout(h.deps, REQUEST)).rejects.toMatchObject({ code, mayHavePaid: false });
    expect(h.signed()).toBe(0);
  });

  it("turns the API's codes into words a visitor can read", async () => {
    const h = harness({}, () => Response.json({ code: "payer_busy", message: "busy" }, { status: 409 }));
    await expect(startLivePayout(h.deps, REQUEST)).rejects.toMatchObject({ code: "payer_busy", status: 409, mayHavePaid: true, message: expect.stringContaining("Try again") });
  });

  it("refuses when PayLine doesn't ask for payment first", async () => {
    const h = harness();
    h.deps = { ...h.deps, fetch: (async () => Response.json({ code: "over_daily_limit", message: "limit" }, { status: 422 })) as unknown as typeof fetch };
    await expect(startLivePayout(h.deps, REQUEST)).rejects.toMatchObject({ code: "over_daily_limit", mayHavePaid: false });
  });
});

describe("FixedWindowLimiter", () => {
  it("allows the limit, refuses the next, and opens again after the window", () => {
    const limiter = new FixedWindowLimiter({ limit: 2, windowMs: 1_000 });
    expect(limiter.take("a", 0).ok).toBe(true);
    expect(limiter.take("a", 10).ok).toBe(true);
    expect(limiter.take("a", 20)).toEqual({ ok: false, retryAfter: 1 });
    expect(limiter.take("b", 20).ok).toBe(true);
    expect(limiter.take("a", 1_000).ok).toBe(true);
  });

  it("gives back a refunded try", () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 1_000 });
    limiter.take("a", 0);
    limiter.refund("a");
    expect(limiter.take("a", 1).ok).toBe(true);
  });

  it("keeps memory bounded", () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }, 3);
    for (const key of ["a", "b", "c", "d", "e"]) limiter.take(key, 0);
    expect(limiter.take("e", 1).ok).toBe(false);
  });
});

describe("oneAtATime", () => {
  it("runs payouts one after another, even when one fails", async () => {
    const order: string[] = [];
    const slow = oneAtATime(async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push("first");
      throw new Error("boom");
    });
    const fast = oneAtATime(async () => {
      order.push("second");
      return 2;
    });
    await expect(slow).rejects.toThrow("boom");
    await expect(fast).resolves.toBe(2);
    expect(order).toEqual(["first", "second"]);
  });
});

describe("liveSteps", () => {
  const states = (p: Payout) => liveSteps(p).map((s) => s.state);

  it("follows a payout from quote to bank", () => {
    expect(states(payout())).toEqual(["done", "active", "waiting", "waiting"]);
    expect(states(payout({ status: "funded", x402: { state: "settled", payer: "G", transaction: "tx1" } }))).toEqual(["done", "done", "active", "waiting"]);
    const settled = payout({ status: "settled", stellar_tx: "tx1", receipt: { contract_id: "C", tx: "tx2", url: "https://stellar.expert/explorer/testnet/tx/tx2" } });
    expect(states(settled)).toEqual(["done", "done", "done", "active"]);
    expect(liveSteps(settled)[2]).toMatchObject({ tx: "tx2", href: "https://stellar.expert/explorer/testnet/tx/tx2" });
    expect(states({ ...settled, status: "paid", bank_transfer_id: "nb_1" })).toEqual(["done", "done", "done", "done"]);
  });

  it("marks the step that failed and explains it", () => {
    const refunding = payout({ status: "refunding", stellar_tx: "tx1", receipt: { contract_id: "C", tx: "tx2", url: "u" } });
    expect(states(refunding)).toEqual(["done", "done", "done", "failed"]);
    expect(problemText(refunding)).toContain("sent back");
    expect(states(payout({ status: "expired" }))).toEqual(["done", "failed", "waiting", "waiting"]);
    expect(problemText(payout({ status: "paid" }))).toBeNull();
  });

  it("knows when to stop following", () => {
    expect(isFinished(payout({ status: "funded" }))).toBe(false);
    expect(isFinished(payout({ status: "paying_bank", bank_transfer_id: null }))).toBe(false);
    expect(isFinished(payout({ status: "paying_bank", bank_transfer_id: "nb_1" }))).toBe(true);
    expect(isFinished(payout({ status: "refunded" }))).toBe(true);
  });
});

describe("live demo send guard", () => {
  const key = Buffer.alloc(32, 7);

  it("accepts a fresh token and refuses a forged, stale or missing one", () => {
    const now = 1_800_000_000_000;
    const token = issueToken(key, now);
    expect(checkToken(key, token, now + 1_000)).toBe("ok");
    expect(checkToken(key, token, now + TOKEN_TTL_MS + 1)).toBe("expired");
    expect(checkToken(Buffer.alloc(32, 8), token, now)).toBe("invalid");
    const [exp, nonce] = token.split(".");
    expect(checkToken(key, `${Number(exp) + 60_000}.${nonce}.${token.split(".")[2]}`, now)).toBe("invalid");
    expect(checkToken(key, null, now)).toBe("missing");
    expect(checkToken(key, "a.b", now)).toBe("invalid");
  });

  it("derives the token key from the payer secret unless its own secret is set", () => {
    const derived = tokenKey({ LIVE_DEMO_PAYER_SECRET: SECRET });
    expect(derived?.length).toBe(32);
    expect(derived?.toString("utf8")).not.toContain(SECRET);
    expect(tokenKey({ LIVE_DEMO_PAYER_SECRET: SECRET, LIVE_DEMO_TOKEN_SECRET: "x".repeat(40) })?.toString("utf8")).toBe("x".repeat(40));
    expect(tokenKey({})).toBeNull();
  });

  it("takes the visitor from x-real-ip or the right-most forwarded hop, never the first", () => {
    const req = (headers: Record<string, string>) => new Request("https://payline.example/api/demo/live/payouts", { method: "POST", headers });
    expect(visitorKey(req({ "x-real-ip": "1.1.1.1", "x-forwarded-for": "9.9.9.9, 2.2.2.2" }))).toBe("1.1.1.1");
    expect(visitorKey(req({ "x-forwarded-for": "9.9.9.9, 2.2.2.2" }))).toBe("2.2.2.2");
    expect(visitorKey(req({}))).toBe("unknown");
  });

  it("answers only pages on this site, never a request with no Origin", () => {
    const req = (headers: Record<string, string>) => new Request("https://payline.example/api/demo/live/payouts", { method: "POST", headers });
    expect(fromThisSite(req({ origin: "https://payline.example" }))).toBe(true);
    expect(fromThisSite(req({}))).toBe(false);
    expect(fromThisSite(req({ origin: "https://evil.example" }))).toBe(false);
    expect(fromThisSite(req({ origin: "https://payline.example", "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(fromThisSite(req({ origin: "https://www.payline.example", "x-forwarded-host": "www.payline.example" }))).toBe(true);
  });

  it("applies the daily cap from settings", () => {
    const day = new FixedWindowLimiter({ limit: 50, windowMs: 86_400_000 });
    expect(day.take("all", 0, 2).ok).toBe(true);
    expect(day.take("all", 1, 2).ok).toBe(true);
    expect(day.take("all", 2, 2).ok).toBe(false);
  });
});
