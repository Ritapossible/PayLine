// An in-process stand-in for the anchor with the same HTTP contract: real
// SEP-10 (so the client's sign-in is exercised), firm quotes, idempotent
// payouts per (account, reference), and statuses the test can move.
import { Horizon, Keypair, Networks, NotFoundError } from "@stellar/stellar-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { Sep10, Sep10Error } from "@payline/stellar";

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
}

export class FakeAnchor {
  readonly signingKey = Keypair.random();
  readonly app: FastifyInstance;
  readonly payouts = new Map<string, FakePayout>();
  readonly quotes = new Map<string, { account: string; amount: string; expires: Date }>();
  readonly calls: string[] = [];
  /** Account names by account number; anything else is "rejected" by the bank. */
  accountNames = new Map<string, string>([["0123456789", "ADA OKAFOR"], ["0000000001", "=HYPERLINK(\"x\")"]]);
  /** When set, every non-auth request fails this way. */
  failWith: { status: number; code: string } | null = null;
  quoteTtlMs = 300_000;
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
      if (error instanceof Sep10Error) return reply.status(401).send({ error: error.message, code: "unauthorized" });
      return reply.status(500).send({ error: String(error), code: "internal" });
    });
    app.addHook("preHandler", async (req, reply) => {
      this.calls.push(`${req.method} ${req.url.split("?")[0] ?? ""}`);
      if (this.failWith && !req.url.startsWith("/auth")) return reply.status(this.failWith.status).send({ error: "failing on purpose", code: this.failWith.code });
    });
    app.get<{ Querystring: { account: string } }>("/auth", (req) => ({ transaction: sep10.challenge(req.query.account), network_passphrase: Networks.TESTNET }));
    app.post<{ Body: { transaction: string } }>("/auth", async (req) => ({ token: await sep10.token(req.body.transaction) }));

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

    app.post<{ Body: { quote_id: string; reference: string; refund_to?: string } }>("/payouts", async (req, reply) => {
      const account = await authed(req.headers.authorization);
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
  }

  /** Forgets payouts, quotes and recorded calls (signed-in tokens stay valid). */
  reset(): void {
    this.payouts.clear();
    this.quotes.clear();
    this.calls.length = 0;
    this.failWith = null;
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
        deposit_address: "MBHT4FUDJDVIQQ4OAWZUWA5MLHAUKL7HOTQXCH7ANG4D5GJU5VFRMAAAAAAAAAAAAH5WWO",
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
