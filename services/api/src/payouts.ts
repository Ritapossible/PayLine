import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { newId } from "@payline/shared";
import { big, type Db, type Queryable, withTransaction } from "./db.js";
import { AnchorError, type AnchorClient, type AnchorPayout, type AnchorPayoutStatus, type AnchorPrice } from "./anchor.js";
import { payoutBody } from "./bodies.js";
import { ApiError } from "./errors.js";
import { recordEvent } from "./events.js";
import { checkKeyLimits, holdKeyLimit, keyLimitLock, keyLimits, releaseKeyLimit } from "./keys.js";

export type PayoutStatus = AnchorPayoutStatus;
export const PAYOUT_STATUSES: readonly PayoutStatus[] = ["awaiting_funds", "funded", "settled", "paying_bank", "paid", "expired", "refunding", "refunded", "needs_support"];
const FINAL = new Set<PayoutStatus>(["paid", "expired", "refunded"]);

/**
 * How far along a payout is. A status read from the anchor is applied only if
 * it is not behind the one we hold, and a final status is never left: two
 * reads can race (a GET and the worker), and an older answer applied last
 * must not move a payout back or send its final webhook twice.
 */
const RANK: Record<PayoutStatus, number> = {
  awaiting_funds: 0,
  funded: 1,
  settled: 2,
  paying_bank: 3,
  refunding: 4,
  paid: 9,
  expired: 9,
  refunded: 9,
  // Not final: the anchor's operator can send a payout on from here (support:retry).
  needs_support: 8,
};

/** True when `next` may replace `current`. */
export function moveAllowed(current: PayoutStatus, next: PayoutStatus): boolean {
  if (FINAL.has(current)) return next === current;
  // An operator can retry a payout that needed support, or refund it; it never goes back to waiting for funds.
  if (current === "needs_support") return next !== "awaiting_funds";
  return RANK[next] >= RANK[current];
}

/**
 * Final statuses customers hear about by webhook (API.md). `payout.settled` is
 * not here: it follows the on-chain receipt, because the anchor can pass
 * through `settled` between two reads and a status we never saw must still
 * produce its event.
 */
const EVENT_FOR: Partial<Record<PayoutStatus, string>> = {
  paid: "payout.paid",
  refunded: "payout.refunded",
  expired: "payout.expired",
  needs_support: "payout.needs_support",
};

/** How long to wait before reading a payout from the anchor again. */
const SYNC_AFTER_MS: Record<PayoutStatus, number | null> = {
  awaiting_funds: 15_000,
  funded: 5_000,
  settled: 5_000,
  paying_bank: 15_000,
  refunding: 10_000,
  paid: null,
  expired: null,
  refunded: null,
  // Read now and then: the anchor's operator may have sent it on.
  needs_support: 300_000,
};

const REFERENCE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** An x402 payout no agent has paid yet is read again only after its deadline (or when a payment arms it). */
const UNARMED_AFTER_DEADLINE_MS = 10_000;

export interface Quote {
  readonly id: string;
  readonly organizationId: string;
  readonly anchorQuoteId: string;
  readonly amountKobo: bigint;
  readonly payUsdc: bigint;
  readonly feeUsdc: bigint;
  readonly totalUsdc: bigint;
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly gapBps: number;
  readonly bank: { readonly code: string; readonly name: string; readonly accountMasked: string; readonly accountName: string };
  /** Keyed hash of the bank account, kept for agent limits per account. */
  readonly accountRef: Buffer | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export interface Payout {
  readonly id: string;
  readonly organizationId: string;
  readonly quoteId: string;
  readonly reference: string;
  readonly anchorPayoutId: string;
  readonly status: PayoutStatus;
  readonly fundingMode: "deposit";
  readonly depositAddress: string;
  readonly fundsDeadline: Date;
  readonly totalUsdc: bigint;
  readonly amountKobo: bigint;
  readonly refundTo: string | null;
  readonly depositTx: string | null;
  readonly receiptTx: string | null;
  readonly refundTx: string | null;
  readonly bankTransferId: string | null;
  readonly bankReference: string | null;
  readonly failure: string | null;
  readonly createdByAgent: string | null;
  readonly x402: { readonly state: "settling" | "settled" | "unknown"; readonly payer: string | null; readonly tx: string | null } | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** When we last read it from the anchor. */
  readonly syncedAt: Date;
}

/** Who is creating a payout: an API key or a signed-in person, always for one organization. */
export interface Actor {
  readonly organizationId: string;
  readonly keyId?: string;
  readonly userId?: string;
  /** An x402 agent, by its wallet. */
  readonly agent?: string;
}

type Row = Record<string, unknown>;
const s = (r: Row, k: string) => r[k] as string;
const ns = (r: Row, k: string) => (r[k] ?? null) as string | null;
const d = (r: Row, k: string) => r[k] as Date;

const toQuote = (r: Row): Quote => ({
  id: s(r, "id"),
  organizationId: s(r, "organization_id"),
  anchorQuoteId: s(r, "anchor_quote_id"),
  amountKobo: big(r["amount_kobo"]),
  payUsdc: big(r["pay_usdc"]),
  feeUsdc: big(r["fee_usdc"]),
  totalUsdc: big(r["total_usdc"]),
  executedRate: big(r["executed_rate"]),
  referenceRate: big(r["reference_rate"]),
  referenceDate: s(r, "reference_date"),
  gapBps: r["gap_bps"] as number,
  bank: { code: s(r, "bank_code"), name: s(r, "bank_name"), accountMasked: s(r, "account_masked"), accountName: s(r, "account_name") },
  accountRef: (r["account_ref"] ?? null) as Buffer | null,
  expiresAt: d(r, "expires_at"),
  createdAt: d(r, "created_at"),
});

const toPayout = (r: Row): Payout => ({
  id: s(r, "id"),
  organizationId: s(r, "organization_id"),
  quoteId: s(r, "quote_id"),
  reference: s(r, "reference"),
  anchorPayoutId: s(r, "anchor_payout_id"),
  status: s(r, "status") as PayoutStatus,
  fundingMode: "deposit",
  depositAddress: s(r, "deposit_address"),
  fundsDeadline: d(r, "funds_deadline"),
  totalUsdc: big(r["total_usdc"]),
  amountKobo: big(r["amount_kobo"]),
  refundTo: ns(r, "refund_to"),
  depositTx: ns(r, "deposit_tx"),
  receiptTx: ns(r, "receipt_tx"),
  refundTx: ns(r, "refund_tx"),
  bankTransferId: ns(r, "bank_transfer_id"),
  bankReference: ns(r, "bank_reference"),
  failure: ns(r, "failure"),
  createdByAgent: ns(r, "created_by_agent"),
  x402: r["x402_state"] ? { state: s(r, "x402_state") as "settling" | "settled" | "unknown", payer: ns(r, "x402_payer"), tx: ns(r, "x402_tx") } : null,
  createdAt: d(r, "created_at"),
  updatedAt: d(r, "updated_at"),
  syncedAt: d(r, "synced_at"),
});

/** Turns an anchor failure into the API's own error. Unknown anchor errors are not passed through verbatim. */
export function fromAnchor(error: unknown): unknown {
  if (!(error instanceof AnchorError)) return error;
  if (error.status === 429) {
    const seconds = error.retryAfterSeconds ?? 30;
    return new ApiError("anchor_busy", `the payout service is busy; try again in ${seconds} seconds`, seconds);
  }
  if (error.transient) {
    if (error.code === "bank_unavailable") return new ApiError("bank_unavailable", "the bank provider is unavailable; try again");
    return new ApiError("anchor_unavailable", "the payout service is unavailable; try again");
  }
  switch (error.code) {
    case "invalid_amount":
      return new ApiError("invalid_amount", error.message);
    case "bank_rejected":
      return new ApiError("account_not_found", "the bank could not find this account");
    case "unknown_bank":
      return new ApiError("invalid_request", "unknown bank code; see GET /v1/banks");
    case "quote_expired":
      return new ApiError("quote_expired", "this quote has expired; get a new one");
    case "quote_used":
      return new ApiError("quote_used", "this quote already has a payout");
    case "reference_conflict":
      return new ApiError("reference_used", "this reference is already used for a different payout");
    case "invalid_refund_address":
      return new ApiError("invalid_request", "refund_to must be a G... Stellar address");
    case "payer_busy":
      return new ApiError("payer_busy", "this wallet already has a payment settling for another payout; retry when that one is funded or expires");
    case "payer_conflict":
    case "payout_closed":
      return new ApiError("quote_expired", "this payout is no longer waiting for funds; use a new reference");
    default:
      return new ApiError("upstream_error", `the payout service refused the request (${error.code})`);
  }
}

async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw fromAnchor(error);
  }
}

/**
 * The anchor's reference for one of our payouts. It is derived from the
 * organization and the customer's reference, so a retry after a crash reaches
 * the same anchor payout instead of creating a second one.
 */
export function anchorReference(organizationId: string, reference: string): string {
  return `pl:${createHash("sha256").update(`${organizationId}\n${reference}`).digest("hex").slice(0, 40)}`;
}

export interface PayoutServiceOptions {
  readonly db: Db;
  readonly anchor: AnchorClient;
  /** The receipts contract, named in the payout snapshot each event carries. */
  readonly contractId: string;
  readonly now?: () => Date;
}

export class PayoutService {
  readonly #db: Db;
  readonly #anchor: AnchorClient;
  readonly #now: () => Date;
  readonly #contractId: string;

  constructor(o: PayoutServiceOptions) {
    this.#db = o.db;
    this.#anchor = o.anchor;
    this.#contractId = o.contractId;
    this.#now = o.now ?? (() => new Date());
  }

  async createQuote(organizationId: string, input: { amountKobo: bigint; bankCode: string; accountNumber: string; accountRef?: Buffer }): Promise<Quote> {
    const q = await call(() => this.#anchor.createQuote({ amountKobo: input.amountKobo, bankCode: input.bankCode, accountNumber: input.accountNumber }));
    if (q.amountKobo !== input.amountKobo) throw new ApiError("upstream_error", "the payout service quoted a different naira amount");
    const { rows } = await this.#db.query(
      `insert into quotes (id, organization_id, anchor_quote_id, amount_kobo, pay_usdc, fee_usdc, total_usdc, executed_rate,
         reference_rate, reference_date, gap_bps, bank_code, bank_name, account_masked, account_name, expires_at, account_ref)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) returning *`,
      [
        newId("qt"),
        organizationId,
        q.id,
        q.amountKobo,
        q.payUsdc,
        q.feeUsdc,
        q.totalUsdc,
        q.executedRate,
        q.referenceRate,
        q.referenceDate,
        q.gapBps,
        q.bank.code,
        q.bank.name,
        q.bank.accountMasked,
        q.bank.accountName,
        q.expiresAt,
        input.accountRef ?? null,
      ],
    );
    return toQuote(rows[0] as Row);
  }

  /** What a payout of this size would cost now, before any bank account is named. Not a quote: nothing is stored or held. */
  async indicativePrice(amountKobo: bigint): Promise<AnchorPrice> {
    const price = await call(() => this.#anchor.indicativePrice(amountKobo));
    if (price.amountKobo !== amountKobo) throw new ApiError("upstream_error", "the payout service priced a different naira amount");
    return price;
  }

  async getQuote(organizationId: string, id: string): Promise<Quote> {
    const { rows } = await this.#db.query("select * from quotes where id = $1 and organization_id = $2", [id, organizationId]);
    if (!rows[0]) throw new ApiError("not_found", "no such quote");
    return toQuote(rows[0] as Row);
  }

  /**
   * Creates a deposit-mode payout from a quote. The (organization, reference)
   * pair is the idempotency key: the same request returns the same payout,
   * and a different request with a used reference is refused.
   */
  async createPayout(actor: Actor, input: { quoteId: string; reference: string; refundTo?: string }): Promise<{ payout: Payout; created: boolean }> {
    if (!REFERENCE.test(input.reference)) throw new ApiError("invalid_request", "reference must be 1 to 64 letters, digits or _ . : -");
    if (input.refundTo !== undefined && !StrKey.isValidEd25519PublicKey(input.refundTo)) {
      throw new ApiError("invalid_request", "refund_to must be a G... Stellar address");
    }
    const existing = await this.#byReference(this.#db, actor.organizationId, input.reference);
    if (existing) return { payout: sameRequest(existing, input), created: false };

    const quote = await this.getQuote(actor.organizationId, input.quoteId);
    if (quote.expiresAt.getTime() <= this.#now().getTime()) throw new ApiError("quote_expired", "this quote has expired; get a new one");
    const used = await this.#db.query<{ reference: string }>("select reference from payouts where quote_id = $1", [quote.id]);
    if (used.rows[0]) {
      // A concurrent identical request may have created it since we looked: that is a repeat, not a reuse.
      const repeat = used.rows[0].reference === input.reference ? await this.#byReference(this.#db, actor.organizationId, input.reference) : null;
      if (repeat) return { payout: sameRequest(repeat, input), created: false };
      throw new ApiError("quote_used", "this quote already has a payout");
    }

    // A key with daily limits: check and hold the amount under the key's lock, so two payouts cannot
    // both slip under. The lock is let go before the anchor is asked; the hold counts meanwhile, and
    // the payout replaces it in one transaction once recorded.
    const limits = actor.keyId ? await keyLimits(this.#db, actor.keyId) : null;
    if (actor.keyId && limits) {
      const keyId = actor.keyId;
      const repeat = await withTransaction(this.#db, async (client) => {
        await keyLimitLock(client, keyId);
        const again = await this.#byReference(client, actor.organizationId, input.reference);
        if (again) return { payout: sameRequest(again, input), created: false };
        const hold = { reference: input.reference, kobo: quote.amountKobo, usdc: quote.totalUsdc };
        await checkKeyLimits(client, keyId, limits, hold, this.#now());
        await holdKeyLimit(client, keyId, hold, this.#now());
        return null;
      });
      if (repeat) return repeat;
      try {
        const a = await this.#askAnchor(actor, input, quote);
        return await withTransaction(this.#db, async (client) => {
          const recorded = await this.#record(client, actor, input, quote, a);
          await releaseKeyLimit(client, keyId, input.reference);
          return recorded;
        });
      } catch (error) {
        await releaseKeyLimit(this.#db, keyId, input.reference).catch(() => undefined);
        throw error;
      }
    }
    return this.#record(this.#db, actor, input, quote, await this.#askAnchor(actor, input, quote));
  }

  /** Asks the anchor for the payout (the anchor's reference makes a retry reach the same one). */
  async #askAnchor(actor: Actor, input: { quoteId: string; reference: string; refundTo?: string }, quote: Quote): Promise<AnchorPayout> {
    const a = await call(() =>
      this.#anchor.createPayout({
        quoteId: quote.anchorQuoteId,
        reference: anchorReference(actor.organizationId, input.reference),
        ...(input.refundTo === undefined ? {} : { refundTo: input.refundTo }),
      }),
    );
    if (a.quoteId !== quote.anchorQuoteId || a.totalUsdc !== quote.totalUsdc) {
      throw new ApiError("upstream_error", "the payout service answered for a different quote");
    }
    return a;
  }

  /** Records the anchor's payout; a concurrent request with the same reference may have done so first. */
  async #record(
    q: Queryable,
    actor: Actor,
    input: { quoteId: string; reference: string; refundTo?: string },
    quote: Quote,
    a: AnchorPayout,
  ): Promise<{ payout: Payout; created: boolean }> {
    const inserted = await q.query(
      `insert into payouts (id, organization_id, quote_id, reference, anchor_payout_id, status, funding_mode, deposit_address,
         funds_deadline, total_usdc, amount_kobo, refund_to, deposit_tx, receipt_tx, refund_tx, bank_transfer_id, bank_reference,
         failure, created_by_key, created_by_user, created_by_agent, next_sync_at)
       values ($1, $2, $3, $4, $5, $6, 'deposit', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       on conflict do nothing returning *`,
      [
        newId("po"),
        actor.organizationId,
        quote.id,
        input.reference,
        a.id,
        a.status,
        a.depositAddress,
        a.fundsDeadline,
        a.totalUsdc,
        quote.amountKobo,
        a.refundTo,
        a.depositTx,
        a.receiptTx,
        a.refundTx,
        a.bankTransferId,
        a.bankReference,
        a.failure,
        actor.keyId ?? null,
        actor.keyId ? null : (actor.userId ?? null),
        actor.keyId || actor.userId ? null : (actor.agent ?? null),
        this.#nextSync(a.status, { unarmedAgent: !actor.keyId && !actor.userId && Boolean(actor.agent), fundsDeadline: a.fundsDeadline }),
      ],
    );
    if (inserted.rows[0]) return { payout: toPayout(inserted.rows[0] as Row), created: true };
    // A concurrent request with the same reference won the insert; answer with its payout.
    const winner = await this.#byReference(q, actor.organizationId, input.reference);
    if (!winner) throw new ApiError("quote_used", "this quote already has a payout");
    return { payout: sameRequest(winner, input), created: false };
  }

  /**
   * One payout, read fresh from the anchor unless it has reached a final
   * status or was read less than `maxAgeMs` ago (the public x402 read sets
   * this, so polling by id cannot turn into one anchor call per request).
   */
  async getPayout(organizationId: string, id: string, o: { maxAgeMs?: number } = {}): Promise<Payout> {
    const { rows } = await this.#db.query("select * from payouts where id = $1 and organization_id = $2", [id, organizationId]);
    if (!rows[0]) throw new ApiError("not_found", "no such payout");
    const payout = toPayout(rows[0] as Row);
    if (FINAL.has(payout.status)) return payout;
    if (o.maxAgeMs && this.#now().getTime() - payout.syncedAt.getTime() < o.maxAgeMs) return payout;
    try {
      return await this.sync(payout);
    } catch (error) {
      // A slow anchor should not hide the payout: answer with the last state we know.
      if (error instanceof AnchorError && error.transient) return payout;
      throw fromAnchor(error);
    }
  }

  /** How many of an organization's payouts reached the bank, and their naira total in kobo, counted in the database. */
  async paidTotals(organizationId: string): Promise<{ count: number; amountKobo: bigint }> {
    const { rows } = await this.#db.query<{ count: string; kobo: string }>(
      "select count(*)::text as count, coalesce(sum(amount_kobo), 0)::text as kobo from payouts where organization_id = $1 and status = 'paid'",
      [organizationId],
    );
    return { count: Number(rows[0]?.count ?? 0), amountKobo: BigInt(rows[0]?.kobo ?? "0") };
  }

  async listPayouts(organizationId: string, options: { status?: PayoutStatus; before?: string; limit: number }): Promise<{ data: Payout[]; nextCursor: string | null }> {
    const params: unknown[] = [organizationId];
    let where = "organization_id = $1";
    if (options.status) {
      params.push(options.status);
      where += ` and status = $${params.length}`;
    }
    if (options.before) {
      params.push(options.before);
      where += ` and id < $${params.length}`;
    }
    params.push(options.limit + 1);
    const { rows } = await this.#db.query(`select * from payouts where ${where} order by id desc limit $${params.length}`, params);
    const data = rows.slice(0, options.limit).map((r) => toPayout(r as Row));
    return { data, nextCursor: rows.length > options.limit ? (data.at(-1)?.id ?? null) : null };
  }

  /** Every payout of an organization created in [from, to), oldest first, with its quote, for the CSV export. */
  async *exportPayouts(organizationId: string, from: Date, to: Date): AsyncGenerator<{ payout: Payout; quote: Quote }> {
    const PAGE = 500;
    let after = "";
    for (;;) {
      const payouts = await this.#db.query(
        "select * from payouts where organization_id = $1 and created_at >= $2 and created_at < $3 and id > $4 order by id limit $5",
        [organizationId, from, to, after, PAGE],
      );
      const page = payouts.rows.map((r) => toPayout(r as Row));
      const quotes = await this.#db.query("select * from quotes where id = any($1)", [page.map((p) => p.quoteId)]);
      const byId = new Map(quotes.rows.map((r) => [s(r as Row, "id"), toQuote(r as Row)]));
      for (const payout of page) {
        const quote = byId.get(payout.quoteId);
        if (!quote) throw new Error(`payout ${payout.id} has no quote`);
        yield { payout, quote };
      }
      const last = page.at(-1);
      if (page.length < PAGE || !last) return;
      after = last.id;
    }
  }

  /** Reads one payout from the anchor and records any change, with its event, in one transaction. */
  async sync(payout: Payout): Promise<Payout> {
    const a = await this.#anchor.getPayout(payout.anchorPayoutId);
    return this.apply(payout.id, a);
  }

  /** Records the anchor's view of a payout. Exposed for tests and the sync worker. */
  apply(id: string, a: AnchorPayout): Promise<Payout> {
    return withTransaction(this.#db, async (client) => {
      const { rows } = await client.query("select * from payouts where id = $1 for update", [id]);
      if (!rows[0]) throw new Error(`payout ${id} vanished`);
      const before = toPayout(rows[0] as Row);
      if (a.id !== before.anchorPayoutId) throw new Error(`anchor answered for ${a.id}, expected ${before.anchorPayoutId}`);
      // The anchor's own updated_at orders two reads: one older than the last applied is stale even
      // when its status could follow ours (needs_support after the operator sent the payout on).
      const applied = (rows[0] as Row)["anchor_updated_at"];
      const stale = a.updatedAt !== null && applied instanceof Date && a.updatedAt.getTime() < applied.getTime();
      if (stale || !moveAllowed(before.status, a.status)) {
        // An older read than the one already recorded (or a final payout): keep what we have.
        const touched = await client.query("update payouts set synced_at = now() where id = $1 returning *", [id]);
        return toPayout(touched.rows[0] as Row);
      }
      // Transactions and bank ids, once known, stay: a read that lacks them is older, not a reversal.
      const next = {
        depositTx: a.depositTx ?? before.depositTx,
        receiptTx: a.receiptTx ?? before.receiptTx,
        refundTx: a.refundTx ?? before.refundTx,
        bankTransferId: a.bankTransferId ?? before.bankTransferId,
        bankReference: a.bankReference ?? before.bankReference,
      };
      const changed =
        a.status !== before.status ||
        next.depositTx !== before.depositTx ||
        next.receiptTx !== before.receiptTx ||
        next.refundTx !== before.refundTx ||
        next.bankTransferId !== before.bankTransferId ||
        next.bankReference !== before.bankReference ||
        a.failure !== before.failure;
      const nextSync = this.#nextSync(a.status, { unarmedAgent: before.createdByAgent !== null && before.x402 === null, fundsDeadline: before.fundsDeadline });
      const updated = await client.query(
        `update payouts set status = $2, deposit_tx = $3, receipt_tx = $4, refund_tx = $5, bank_transfer_id = $6,
           bank_reference = $7, failure = $8, synced_at = now(), next_sync_at = $9,
           updated_at = case when $10 then now() else updated_at end,
           anchor_updated_at = greatest(anchor_updated_at, $11::timestamptz)
         where id = $1 returning *`,
        [id, a.status, next.depositTx, next.receiptTx, next.refundTx, next.bankTransferId, next.bankReference, a.failure, nextSync, changed, a.updatedAt],
      );
      let after = toPayout(updated.rows[0] as Row);
      if (after.status === "expired" && after.x402 && after.x402.state !== "settled") {
        // The deadline passed and the anchor saw no deposit, so an x402 payment the facilitator never confirmed did not
        // fund this payout (a late transfer is returned by the anchor). Stop counting it against the agent limits.
        const released = await client.query(
          "update payouts set x402_state = null, x402_payer = null, x402_at = null where id = $1 and x402_state in ('settling', 'unknown') returning *",
          [id],
        );
        if (released.rows[0]) after = toPayout(released.rows[0] as Row);
      }
      if (before.receiptTx === null && after.receiptTx !== null) await recordPayoutEvent(client, after, "payout.settled", this.#contractId);
      const type = EVENT_FOR[after.status];
      if (after.status !== before.status && type) await recordPayoutEvent(client, after, type, this.#contractId);
      return after;
    });
  }

  /** Syncs payouts that are due, oldest first. Returns how many were read. */
  async syncDue(limit = 25): Promise<number> {
    const { rows } = await this.#db.query("select * from payouts where next_sync_at <= now() order by next_sync_at limit $1", [limit]);
    for (const row of rows) {
      const payout = toPayout(row as Row);
      try {
        await this.sync(payout);
      } catch (error) {
        // Back off this one payout and carry on with the rest.
        await this.#db.query("update payouts set next_sync_at = now() + interval '60 seconds' where id = $1", [payout.id]);
        if (!(error instanceof AnchorError)) throw error;
      }
    }
    return rows.length;
  }

  /**
   * When the worker reads a payout next. An x402 payout that no agent has paid
   * yet (most 402s are never paid) waits until its deadline has passed, so
   * unpaid 402s cost one anchor read each, not one every 15 seconds; arming it
   * with a payment brings it forward (x402.ts).
   */
  #nextSync(status: PayoutStatus, o: { unarmedAgent: boolean; fundsDeadline: Date }): Date | null {
    const after = SYNC_AFTER_MS[status];
    if (after === null) return null;
    const now = this.#now().getTime();
    if (status === "awaiting_funds" && o.unarmedAgent) return new Date(Math.max(now + after, o.fundsDeadline.getTime() + UNARMED_AFTER_DEADLINE_MS));
    return new Date(now + after);
  }

  /**
   * x402: tells the anchor which wallet's plain transfer funds this payout,
   * before the transfer is settled, and then which transaction it was, so the
   * anchor's watcher can match it.
   */
  async expectPayer(payout: Payout, payer: string, transaction?: string): Promise<void> {
    await call(() => this.#anchor.expectPayer(payout.anchorPayoutId, payer, transaction));
  }

  /** Undoes expectPayer after a settlement that certainly did not happen. */
  async clearPayer(payout: Payout): Promise<void> {
    await call(() => this.#anchor.clearPayer(payout.anchorPayoutId));
  }

  /** A payout by its organization's reference, or null. */
  findByReference(organizationId: string, reference: string): Promise<Payout | null> {
    return this.#byReference(this.#db, organizationId, reference);
  }

  /** A payout by id, as stored (no anchor read). */
  async stored(id: string): Promise<Payout | null> {
    const { rows } = await this.#db.query("select * from payouts where id = $1", [id]);
    return rows[0] ? toPayout(rows[0] as Row) : null;
  }

  async #byReference(q: Queryable, organizationId: string, reference: string): Promise<Payout | null> {
    const { rows } = await q.query("select * from payouts where organization_id = $1 and reference = $2", [organizationId, reference]);
    return rows[0] ? toPayout(rows[0] as Row) : null;
  }
}

function sameRequest(existing: Payout, input: { quoteId: string; refundTo?: string }): Payout {
  if (existing.quoteId !== input.quoteId || existing.refundTo !== (input.refundTo ?? null)) {
    throw new ApiError("reference_used", "this reference is already used for a different payout");
  }
  return existing;
}

/**
 * Writes an event with a snapshot of the payout as it is now, and one pending
 * webhook delivery per endpoint that wants it, in the caller's transaction.
 */
async function recordPayoutEvent(q: Queryable, payout: Payout, type: string, contractId: string): Promise<void> {
  await recordEvent(q, { organizationId: payout.organizationId, type, payoutId: payout.id, data: { payout: payoutBody(payout, contractId) } });
}
