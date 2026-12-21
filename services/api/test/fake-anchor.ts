// An in-process stand-in for the anchor with the same HTTP contract: real
// SEP-10 (so the client's sign-in is exercised), firm quotes, idempotent
// payouts per (account, reference), and statuses the test can move.
import { Account, Horizon, Keypair, MuxedAccount, Networks, NotFoundError } from "@stellar/stellar-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { Sep10, Sep10Error } from "@payline/stellar";
import { createHash } from "node:crypto";
import { NGN_DECIMALS, USDC_DECIMALS, executedRate, formatUnits, gapBps, nairaForUsdc, parseUsdc } from "@payline/shared";

/** The anchor's offered rate in these tests (1% under the reference). */
export const PAYROLL_RATE = 13_830_613_830n;
export const REFERENCE_RATE = 13_970_317_000n;

export interface FakeLeg {
  run_id: string;
  chunk: number;
  payee_id: number;
  quote_id: string;
  status: string;
  bank_transfer_id: string | null;
  bank_reference: string | null;
  refund_tx: string | null;
  failure: string | null;
}

export const ANCHOR_HOME = "anchor.test";
export const ANCHOR_URL = `http://${ANCHOR_HOME}`;
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC_ASSET = `stellar:USDC:${USDC_ISSUER}`;

interface FakePayout {
  id: string;
  account: string;
  quote_id: string;
  reference: string;
  status: string;
  refund_to: string | null;
  deposit_tx: string | null;
  receipt_tx: string | null;
  refund_tx: string | null;
  bank_status: string | null;
  transfer_id: string | null;
  bank_reference: string | null;
  failure: string | null;
  expected_payer: string | null;
  expected_tx: string | null;
}

export class FakeAnchor {
  readonly signingKey = Keypair.random();
  /** The anchor's own account: each payout gets a muxed deposit address on it, and x402 pays it plainly. */
  readonly account = Keypair.random().publicKey();
  readonly app: FastifyInstance;
  readonly payouts = new Map<string, FakePayout>();
  readonly quotes = new Map<string, { account: string; amount: string; expires: Date }>();
  readonly calls: string[] = [];
  /** Account names by account number; anything else is "rejected" by the bank. */
  accountNames = new Map<string, string>([["0123456789", "ADA OKAFOR"], ["0123456780", "BAYO ADE"], ["0123456781", "CHIOMA EZE"], ["0000000001", "=HYPERLINK(\"x\")"]]);
  /** When set, POST /payouts waits for it, as a slow anchor would. */
  payoutGate: Promise<void> | null = null;
  /** When set, every non-auth request fails this way. */
  failWith: { status: number; code: string } | null = null;
  quoteTtlMs = 300_000;
  /** Bank accounts registered with the anchor, by bank_ref. */
  readonly bankAccounts = new Map<string, { bank_code: string; account_number: string; account_name: string }>();
  readonly payrollQuotes = new Map<string, { account: string; bank_ref: string; sell: string; expires: Date }>();
  readonly legs: FakeLeg[] = [];
  /** Reference date on payroll quotes; a test can change it to mimic the CBN publishing mid-preview. */
  referenceDates: string[] = [];
  #seq = 0;
  #used = new Set<string>();
  #revoked = false;

  constructor() {
    const sep10 = new Sep10({
      claim: ({ txHash }) => Promise.resolve(!this.#used.has(txHash) && Boolean(this.#used.add(txHash))),
      horizon: { loadAccount: () => Promise.reject(new NotFoundError("not found", {})) } as unknown as Horizon.Server,
      signingKey: this.signingKey,
      jwtSecret: "a".repeat(32),
      homeDomain: ANCHOR_HOME,
      webAuthDomain: ANCHOR_HOME,
      issuer: `${ANCHOR_URL}/auth`,
      networkPassphrase: Networks.TESTNET,
    });
    const app = Fastify();
    this.app = app;
    const authed = async (authorization: string | undefined): Promise<string> => {
      if (this.#revoked) {
        this.#revoked = false;
        throw new Sep10Error("token revoked");
      }
      return sep10.verify(authorization);
    };
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof Sep10Error) return reply.status(403).send({ type: "authentication_required", error: error.message, code: "unauthorized" });
      return reply.status(500).send({ error: String(error), code: "internal" });
    });
    app.addHook("preHandler", async (req, reply) => {
      this.calls.push(`${req.method} ${req.url.split("?")[0] ?? ""}`);
      if (this.failWith && !req.url.startsWith("/auth")) return reply.status(this.failWith.status).send({ error: "failing on purpose", code: this.failWith.code });
    });
    app.get<{ Querystring: { account: string } }>("/auth", (req) => ({ transaction: sep10.challenge(req.query.account), network_passphrase: Networks.TESTNET }));
    app.post<{ Body: { transaction: string } }>("/auth", async (req) => ({ token: await sep10.token(req.body.transaction) }));

    // Indicative price: no sign-in, nothing stored. ₦50,000.00 at the numbers below; other amounts scale.
    app.get<{ Querystring: Record<string, string> }>("/sep38/price", async (req, reply) => {
      const q = req.query;
      if (q["sell_asset"] !== USDC_ASSET || q["buy_asset"] !== "iso4217:NGN" || q["context"] !== "sep31") return reply.status(400).send({ error: "bad pair", code: "unsupported_pair" });
      if (q["buy_amount"] === "1.00") return reply.status(400).send({ error: "amount is below the ₦100 minimum", code: "invalid_amount" });
      return {
        sell_asset: USDC_ASSET,
        sell_amount: "36.3324439",
        buy_asset: "iso4217:NGN",
        buy_amount: q["buy_amount"],
        price: "0.000723033708",
        total_price: "0.000726648878",
        fee: { total: "0.1807585", asset: USDC_ASSET, details: [] },
      };
    });

    app.post<{ Body: Record<string, string> }>("/sep38/quote", async (req, reply) => {
      const account = await authed(req.headers.authorization);
      const b = req.body;
      if (b["sell_asset"] !== USDC_ASSET || b["buy_asset"] !== "iso4217:NGN" || b["context"] !== "sep31") return reply.status(400).send({ error: "bad pair", code: "unsupported_pair" });
      const name = this.accountNames.get(b["payline_account_number"] ?? "");
      if (!name) return reply.status(400).send({ error: "Nomba: account not found", code: "bank_rejected" });
      if (b["buy_amount"] === "1.00") return reply.status(400).send({ error: "the smallest payout is ₦100.00", code: "invalid_amount" });
      const id = `qt_fake${++this.#seq}`;
      const expires = new Date(Date.now() + this.quoteTtlMs);
      this.quotes.set(id, { account, amount: b["buy_amount"] ?? "", expires });
      // ₦50,000.00 at the numbers in the anchor's own tests.
      return reply.status(201).send({
        id,
        expires_at: expires.toISOString(),
        sell_asset: USDC_ASSET,
        sell_amount: "36.3324439",
        buy_asset: "iso4217:NGN",
        buy_amount: b["buy_amount"],
        price: "0.000723033708",
        total_price: "0.000726648878",
        fee: { total: "0.1807585", asset: USDC_ASSET, details: [] },
        payline_bank: { code: b["payline_bank_code"], name: "Guaranty Trust Bank", account_number: "******6789", account_name: name },
        payline_rates: {
          executed_rate: "1383.0613830",
          reference_rate: "1397.0317000",
          reference_date: "2026-12-14",
          reference_sha256: "ab".repeat(32),
          gap_bps: 100,
          spread_bps: 100,
          fee_bps: 50,
        },
      });
    });

    app.post<{ Body: { bank_code: string; account_number: string } }>("/bank-accounts", async (req, reply) => {
      await authed(req.headers.authorization);
      const name = this.accountNames.get(req.body.account_number);
      if (!name) return reply.status(400).send({ error: "Nomba: account not found", code: "bank_rejected" });
      const ref = createHash("sha256").update(`${req.body.bank_code}:${req.body.account_number}`).digest("hex");
      this.bankAccounts.set(ref, { bank_code: req.body.bank_code, account_number: req.body.account_number, account_name: name });
      return reply.status(201).send(this.bankBody(ref));
    });

    app.get<{ Params: { ref: string } }>("/bank-accounts/:ref", async (req, reply) => {
      await authed(req.headers.authorization);
      if (!this.bankAccounts.has(req.params.ref)) return reply.status(404).send({ error: "unknown", code: "unknown_bank_account" });
      return this.bankBody(req.params.ref);
    });

    app.post<{ Body: { sell_asset: string; sell_amount: string; bank_ref: string } }>("/payroll/quotes", async (req, reply) => {
      const account = await authed(req.headers.authorization);
      const b = req.body;
      if (b.sell_asset !== USDC_ASSET) return reply.status(400).send({ error: "bad asset", code: "unsupported_pair" });
      if (!this.bankAccounts.has(b.bank_ref)) return reply.status(404).send({ error: "unknown bank account", code: "unknown_bank_account" });
      const sell = parseUsdc(b.sell_amount);
      const kobo = nairaForUsdc(sell, PAYROLL_RATE);
      if (kobo < 10_000n) return reply.status(400).send({ error: "the smallest payout is ₦100.00", code: "invalid_amount" });
      const id = `pq_fake${++this.#seq}`;
      const expires = new Date(Date.now() + this.quoteTtlMs);
      this.payrollQuotes.set(id, { account, bank_ref: b.bank_ref, sell: b.sell_amount, expires });
      const executed = executedRate(sell, kobo);
      const bank = this.bankAccounts.get(b.bank_ref);
      return reply.status(201).send({
        id,
        kind: "payroll",
        expires_at: expires.toISOString(),
        sell_asset: USDC_ASSET,
        sell_amount: formatUnits(sell, USDC_DECIMALS, USDC_DECIMALS),
        buy_asset: "iso4217:NGN",
        buy_amount: formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS),
        bank_ref: b.bank_ref,
        payline_bank: { code: bank?.bank_code, name: "Guaranty Trust Bank", account_number: "******6789", account_name: bank?.account_name },
        payline_rates: {
          executed_rate: formatUnits(executed, 7, 7),
          reference_rate: formatUnits(REFERENCE_RATE, 7, 7),
          reference_date: this.referenceDates.shift() ?? "2026-12-14",
          reference_sha256: "ab".repeat(32),
          gap_bps: gapBps(REFERENCE_RATE, executed),
          spread_bps: 100,
        },
      });
    });

    app.post<{ Body: { run_id: string; chunk: number; legs: { payee_id: number; quote_id: string }[] } }>("/payroll/legs", async (req, reply) => {
      const account = await authed(req.headers.authorization);
      const b = req.body;
      for (const l of b.legs) {
        const q = this.payrollQuotes.get(l.quote_id);
        if (!q || q.account !== account) return reply.status(404).send({ error: "quote not found", code: "quote_not_found" });
      }
      for (const l of b.legs) {
        if (this.legs.some((x) => x.run_id === b.run_id && x.payee_id === l.payee_id)) continue;
        this.legs.push({ run_id: b.run_id, chunk: b.chunk, payee_id: l.payee_id, quote_id: l.quote_id, status: "awaiting_receipt", bank_transfer_id: null, bank_reference: null, refund_tx: null, failure: null });
      }
      return { legs: this.legs.filter((x) => x.run_id === b.run_id && x.chunk === b.chunk).map((x) => this.legBody(x)) };
    });

    app.get<{ Params: { runId: string } }>("/payroll/runs/:runId", async (req) => {
      await authed(req.headers.authorization);
      return { legs: this.legs.filter((x) => x.run_id === req.params.runId).map((x) => this.legBody(x)) };
    });

    app.post<{ Body: { quote_id: string; reference: string; refund_to?: string } }>("/payouts", async (req, reply) => {
      const account = await authed(req.headers.authorization);
      if (this.payoutGate) await this.payoutGate;
      const b = req.body;
      const quote = this.quotes.get(b.quote_id);
      if (!quote || quote.account !== account) return reply.status(404).send({ error: "quote not found", code: "quote_not_found" });
      const same = [...this.payouts.values()].find((p) => p.account === account && p.reference === b.reference);
      if (same) {
        if (same.quote_id !== b.quote_id) return reply.status(409).send({ error: "reference used", code: "reference_conflict" });
        return reply.status(200).send(this.body(same));
      }
      if ([...this.payouts.values()].some((p) => p.quote_id === b.quote_id)) return reply.status(409).send({ error: "quote used", code: "quote_used" });
      const p: FakePayout = {
        id: `po_fake${++this.#seq}`,
        account,
        quote_id: b.quote_id,
        reference: b.reference,
        status: "awaiting_funds",
        refund_to: b.refund_to ?? null,
        deposit_tx: null,
        receipt_tx: null,
        refund_tx: null,
        bank_status: null,
        transfer_id: null,
        bank_reference: null,
        failure: null,
        expected_payer: null,
        expected_tx: null,
      };
      this.payouts.set(p.id, p);
      return reply.status(201).send(this.body(p));
    });

    app.get<{ Params: { id: string } }>("/payouts/:id", async (req, reply) => {
      const account = await authed(req.headers.authorization);
      const p = this.payouts.get(req.params.id);
      if (!p || p.account !== account) return reply.status(404).send({ error: "payout not found", code: "payout_not_found" });
      return this.body(p);
    });

    app.put<{ Params: { id: string }; Body: { payer: string; transaction?: string } }>("/payouts/:id/payer", async (req, reply) => {
      const r = this.#arm(req.params.id, await authed(req.headers.authorization), req.body.payer, req.body.transaction);
      return reply.status(r.status).send(r.body);
    });
    app.delete<{ Params: { id: string } }>("/payouts/:id/payer", async (req, reply) => {
      const r = this.#arm(req.params.id, await authed(req.headers.authorization), null);
      return reply.status(r.status).send(r.body);
    });
  }

  /** Same rules as the anchor: owner only, still waiting, one waiting payout per wallet. */
  #arm(id: string, account: string, payer: string | null, transaction?: string): { status: number; body: unknown } {
    const p = this.payouts.get(id);
    if (!p || p.account !== account) return { status: 404, body: { error: "payout not found", code: "payout_not_found" } };
    if (payer === null) {
      if (p.status === "awaiting_funds") Object.assign(p, { expected_payer: null, expected_tx: null });
      return { status: 200, body: this.body(p) };
    }
    if (transaction !== undefined) {
      if (p.status !== "awaiting_funds" || p.expected_payer !== payer || (p.expected_tx ?? transaction) !== transaction) {
        return { status: 409, body: { error: "closed", code: "payout_closed" } };
      }
      p.expected_tx = transaction;
      return { status: 200, body: this.body(p) };
    }
    if (p.status !== "awaiting_funds") return { status: 409, body: { error: "closed", code: "payout_closed" } };
    if (p.expected_payer !== null && p.expected_payer !== payer) return { status: 409, body: { error: "other payer", code: "payer_conflict" } };
    const busy = [...this.payouts.values()].some((o) => o.id !== id && o.status === "awaiting_funds" && o.expected_payer === payer && o.expected_tx === null);
    if (busy) return { status: 409, body: { error: "payer busy", code: "payer_busy" } };
    p.expected_payer = payer;
    return { status: 200, body: this.body(p) };
  }

  /** Forgets payouts, quotes and recorded calls (signed-in tokens stay valid). */
  reset(): void {
    this.payouts.clear();
    this.quotes.clear();
    this.payrollQuotes.clear();
    this.bankAccounts.clear();
    this.legs.length = 0;
    this.referenceDates = [];
    this.calls.length = 0;
    this.failWith = null;
    this.payoutGate = null;
    this.quoteTtlMs = 300_000;
  }

  /** Makes the next authenticated request fail with 401, as if the anchor's secret changed. */
  revokeTokens(): void {
    this.#revoked = true;
  }

  move(id: string, change: Partial<FakePayout>): void {
    const p = this.payouts.get(id);
    if (!p) throw new Error(`no fake payout ${id}`);
    Object.assign(p, change);
  }

  /** A fetch that answers from this server in-process. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const res = await this.app.inject({
      method: (init?.method ?? "GET") as "GET",
      url: url.pathname + url.search,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      ...(init?.body ? { payload: String(init.body) } : {}),
    });
    return new Response(res.body, { status: res.statusCode, headers: { "content-type": "application/json" } });
  };

  moveLeg(runId: bigint, payeeId: number, change: Partial<FakeLeg>): void {
    const leg = this.legs.find((l) => l.run_id === runId.toString() && l.payee_id === payeeId);
    if (!leg) throw new Error(`no fake leg ${runId}/${payeeId}`);
    Object.assign(leg, change);
  }

  bankBody(ref: string) {
    const b = this.bankAccounts.get(ref);
    return { bank_ref: ref, bank_code: b?.bank_code, bank_name: "Guaranty Trust Bank", account_number: `******${b?.account_number.slice(-4)}`, account_name: b?.account_name };
  }

  legBody(l: FakeLeg) {
    return {
      run_id: l.run_id,
      chunk: l.chunk,
      payee_id: l.payee_id,
      quote_id: l.quote_id,
      status: l.status,
      bank: { provider: "nomba", status: null, transfer_id: l.bank_transfer_id, reference: l.bank_reference },
      refund_tx: l.refund_tx,
      failure: l.failure,
    };
  }

  body(p: FakePayout) {
    const quote = this.quotes.get(p.quote_id);
    return {
      id: p.id,
      status: p.status,
      quote_id: p.quote_id,
      reference: p.reference,
      amount_ngn: quote?.amount,
      total_usdc: "36.3324439",
      funding: {
        mode: "deposit",
        deposit_address: new MuxedAccount(new Account(this.account, "0"), String(1000 + Number(p.id.replace(/\D/g, "")))).accountId(),
        expected_payer: p.expected_payer,
        asset: "USDC",
        amount: "36.3324439",
        funds_deadline: quote?.expires.toISOString(),
      },
      refund_to: p.refund_to,
      stellar: { deposit_tx: p.deposit_tx, receipt_tx: p.receipt_tx, refund_tx: p.refund_tx },
      bank: { provider: "nomba", status: p.bank_status, transfer_id: p.transfer_id, reference: p.bank_reference },
      failure: p.failure,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  }
}
