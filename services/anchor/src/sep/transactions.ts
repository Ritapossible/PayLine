/**
 * SEP-6, SEP-24 and SEP-31 transactions over the one payout engine.
 *
 * Each protocol only decides how the amount and the bank account are agreed:
 * - SEP-6 withdraw-exchange: a SEP-38 quote plus the caller's SEP-12 bank details;
 * - SEP-6 withdraw: the amount the wallet names, or, with none, the amount it
 *   sends: the firm quote is then made when the USDC arrives;
 * - SEP-24: the anchor's own form, where the user names the bank and the naira;
 * - SEP-31: a sending anchor's quote, sender and receiver (both SEP-12).
 * From then on every transaction is an ordinary Payline payout: same deposit
 * matching, same on-chain receipt, same bank transfer and the same refunds.
 * The wallet pays the anchor's G address with a memo id (the payout's muxed
 * id), or the muxed address itself.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, maskAccount, newId } from "@payline/shared";
import { withTransaction, type Db } from "../db/index.js";
import { BankRailError } from "@payline/bank-rail";
import { MAX_PAYOUT_KOBO, MIN_PAYOUT_KOBO, PricingError } from "../pricing.js";
import { QuoteError, type QuoteService } from "../quotes.js";
import { getPayout, getPayoutByReference, getQuote, toPayout, toQuote, type PayoutRow, type PayoutStatus, type QuoteRow } from "../store.js";
import type { CustomerRow, CustomerService, CustomerType } from "./customers.js";

export type SepProtocol = "sep6" | "sep24" | "sep31";
type SepKind = "withdrawal" | "withdrawal-exchange" | "receive";

export class SepError extends Error {
  override readonly name = "SepError";
  constructor(
    readonly code:
      | "transaction_not_found"
      | "customer_info_needed"
      | "customer_not_accepted"
      | "amount_mismatch"
      | "invalid_request"
      | "form_expired"
      | "form_used",
    message: string,
    /** For customer_info_needed: which SEP-12 type the caller must complete. */
    readonly customerType?: CustomerType,
  ) {
    super(message);
  }
}

export interface SepTransactionRow {
  readonly id: string;
  readonly protocol: SepProtocol;
  readonly kind: SepKind;
  readonly account: string;
  readonly payoutId: string | null;
  readonly customerId: string | null;
  readonly senderId: string | null;
  readonly sep38QuoteId: string | null;
  readonly formTokenSha256: Buffer | null;
  readonly formExpiresAt: Date | null;
  readonly lang: string | null;
  readonly closedReason: string | null;
  /** SEP-6 withdraw without an amount: the memo the wallet pays with, and until when. */
  readonly openMuxId: bigint | null;
  readonly openDeadline: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

type Row = Record<string, unknown>;
const opt = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toTx(r: Row): SepTransactionRow {
  return {
    id: String(r["id"]),
    protocol: r["protocol"] as SepProtocol,
    kind: r["kind"] as SepKind,
    account: String(r["account"]),
    payoutId: opt(r["payout_id"]),
    customerId: opt(r["customer_id"]),
    senderId: opt(r["sender_id"]),
    sep38QuoteId: opt(r["sep38_quote_id"]),
    formTokenSha256: (r["form_token_sha256"] as Buffer | null) ?? null,
    formExpiresAt: r["form_expires_at"] ? new Date(String(r["form_expires_at"])) : null,
    lang: opt(r["lang"]),
    closedReason: opt(r["closed_reason"]),
    openMuxId: r["open_mux_id"] === null || r["open_mux_id"] === undefined ? null : BigInt(String(r["open_mux_id"])),
    openDeadline: r["open_deadline"] ? new Date(String(r["open_deadline"])) : null,
    createdAt: new Date(String(r["created_at"])),
    updatedAt: new Date(String(r["updated_at"])),
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** The payment an open SEP-6 withdrawal received, before (or instead of) its payout. */
export interface OpenDeposit {
  readonly amountUsdc: bigint;
  readonly txHash: string;
  readonly disposition: "awaiting_quote" | "matched" | "refund_due" | "refunded";
  readonly reason: string | null;
  readonly refundTx: string | null;
}

/** A transaction with the payout and quote behind it, when they exist. */
export interface SepView {
  readonly tx: SepTransactionRow;
  readonly payout: PayoutRow | null;
  readonly quote: QuoteRow | null;
  /** Open SEP-6 withdrawals only: the payment received, if any. */
  readonly deposit?: OpenDeposit | null;
}

/** Quote failures that waiting cannot fix: the amount, the account or the customer. Anything else is retried. */
const TRANSIENT_QUOTE_ERRORS = new Set(["oracle_unavailable", "rate_unavailable"]);
function quoteRefusedForGood(error: unknown): boolean {
  if (error instanceof PricingError || error instanceof SepError) return true;
  if (error instanceof QuoteError) return !TRANSIENT_QUOTE_ERRORS.has(error.code);
  if (error instanceof BankRailError) return !error.retryable;
  return false;
}
/** How long a payment waits for a quote through outages (price sources, the bank, RPC) before it is returned. */
const OPEN_QUOTE_PATIENCE_MS = 60 * 60_000;

export interface SepTransactionsOptions {
  readonly db: Db;
  readonly quotes: QuoteService;
  readonly customers: CustomerService;
  /** How long a SEP-24 form link works. */
  readonly formTtlSeconds?: number;
  /** How long a SEP-6 withdrawal opened without an amount waits for its payment. */
  readonly openTtlSeconds?: number;
  readonly log?: (message: string) => void;
  readonly now?: () => Date;
}

export class SepTransactions {
  readonly #o: SepTransactionsOptions;

  constructor(options: SepTransactionsOptions) {
    this.#o = options;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  /**
   * SEP-6 withdraw-exchange: USDC in, naira to the caller's bank account.
   * `amountUsdc` must be exactly the quote's sell amount, so the wallet and
   * the anchor agree on one number before anything is paid.
   */
  async withdrawExchange(account: string, input: { quoteId: string; amountUsdc: bigint }): Promise<SepView> {
    const customer = await this.#accepted(account, "sep6-withdraw");
    return this.#fromQuote("sep6", "withdrawal-exchange", account, input, customer, null);
  }

  /**
   * SEP-6 plain withdraw. With an amount, the wallet names the USDC it will send (fee included) and the
   * anchor fixes a firm quote on the spot; the payment must match it exactly. Without one, the wallet gets
   * a memo and may send any amount within the limits before the deadline; the firm quote is made for
   * exactly what arrives (quoteOpenDeposits), at the rate of that moment.
   */
  async withdraw(account: string, input: { amountUsdc?: bigint }): Promise<SepView> {
    const customer = await this.#accepted(account, "sep6-withdraw");
    const bankCode = customer.bankNumber;
    const accountNumber = customer.bankAccountNumber;
    if (bankCode === null || accountNumber === null) throw new SepError("customer_info_needed", "add a bank account first", customer.type);
    if (input.amountUsdc === undefined) {
      const muxId = await this.#o.quotes.nextMuxId();
      const deadline = new Date(this.#now().getTime() + (this.#o.openTtlSeconds ?? 86_400) * 1000);
      const { rows } = await this.#o.db.query(
        `insert into sep_transactions (id, protocol, kind, account, customer_id, open_mux_id, open_deadline)
         values ($1, 'sep6', 'withdrawal', $2, $3, $4, $5) returning *`,
        [newId("tx", this.#now().getTime()), account, customer.id, muxId.toString(), deadline],
      );
      return { tx: toTx(rows[0] as Row), payout: null, quote: null, deposit: null };
    }
    const quote = await this.#o.quotes.createQuote({ sellUsdc: input.amountUsdc, bankCode, accountNumber, account });
    const id = newId("tx", this.#now().getTime());
    const payout = await this.#o.quotes.createPayout({ quoteId: quote.id, reference: id, account });
    const { rows } = await this.#o.db.query(
      `insert into sep_transactions (id, protocol, kind, account, payout_id, customer_id)
       values ($1, 'sep6', 'withdrawal', $2, $3, $4) returning *`,
      [id, account, payout.id, customer.id],
    );
    return { tx: toTx(rows[0] as Row), payout, quote };
  }

  /** SEP-31: a sending anchor pays USDC and the receiver gets naira. Quotes are required. */
  async receive(account: string, input: { quoteId: string; amountUsdc: bigint; senderId: string; receiverId: string }): Promise<SepView> {
    const sender = await this.#customerById(account, input.senderId, "sep31-sender");
    const receiver = await this.#customerById(account, input.receiverId, "sep31-receiver");
    return this.#fromQuote("sep31", "receive", account, input, receiver, sender);
  }

  async #fromQuote(
    protocol: "sep6" | "sep31",
    kind: SepKind,
    account: string,
    input: { quoteId: string; amountUsdc: bigint },
    receiver: CustomerRow,
    sender: CustomerRow | null,
  ): Promise<SepView> {
    const unbound = await this.#o.quotes.unboundQuote(input.quoteId, account);
    if (!unbound || unbound.context !== protocol) throw new SepError("invalid_request", `quote ${input.quoteId} was not made for ${protocol}`);
    if (input.amountUsdc !== unbound.totalUsdc) {
      throw new SepError("amount_mismatch", `amount must equal the quote's sell_amount, ${formatUnits(unbound.totalUsdc, USDC_DECIMALS, USDC_DECIMALS)}`);
    }
    const bankCode = receiver.bankNumber;
    const accountNumber = receiver.bankAccountNumber;
    if (bankCode === null || accountNumber === null) throw new SepError("customer_info_needed", "the receiver has no bank account", receiver.type);

    const quote = await this.#o.quotes.bindQuote({ quoteId: unbound.id, account, bankCode, accountNumber });
    const id = newId("tx", this.#now().getTime());
    const payout = await this.#o.quotes.createPayout({ quoteId: quote.id, reference: id, account });
    const { rows } = await this.#o.db.query(
      `insert into sep_transactions (id, protocol, kind, account, payout_id, customer_id, sender_id, sep38_quote_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [id, protocol, kind, account, payout.id, receiver.id, sender?.id ?? null, unbound.id],
    );
    return { tx: toTx(rows[0] as Row), payout, quote };
  }

  /**
   * Makes the firm quote and the payout for each payment an open SEP-6
   * withdrawal received, for exactly the USDC that arrived, then funds the
   * payout with it. From there the settler takes over as for any payout. A
   * payment no quote can be made for (outside the limits, the bank account no
   * longer checks out, the price sources down for an hour) is refunded.
   * Idempotent: a payout already made for the transaction is reused.
   */
  async quoteOpenDeposits(): Promise<void> {
    const { rows } = await this.#o.db.query<{ operation_id: string; tx_hash: string; from_account: string; amount_usdc: string; received_at: Date; sep_transaction_id: string }>(
      `select operation_id, tx_hash, from_account, amount_usdc, received_at, sep_transaction_id
         from deposits where disposition = 'awaiting_quote' order by received_at limit 20`,
    );
    for (const d of rows) {
      const tx = await this.#row(d.sep_transaction_id);
      if (!tx || tx.openMuxId === null || !tx.customerId) continue;
      try {
        await this.#quoteOpen(tx, d);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const waited = this.#now().getTime() - new Date(d.received_at).getTime();
        if (!quoteRefusedForGood(error) && waited < OPEN_QUOTE_PATIENCE_MS) {
          this.#o.log?.(`${tx.id}: no quote yet for the ${formatUnits(BigInt(d.amount_usdc), USDC_DECIMALS)} USDC received, will retry: ${message}`);
          continue;
        }
        await withTransaction(this.#o.db, async (client) => {
          await client.query("update deposits set disposition = 'refund_due', reason = $2 where operation_id = $1 and disposition = 'awaiting_quote'", [
            d.operation_id,
            `no quote for this amount: ${message}`,
          ]);
          await client.query("update sep_transactions set closed_reason = $2, updated_at = now() where id = $1", [tx.id, `refunded: ${message}`]);
        });
        this.#o.log?.(`${tx.id}: refunding the payment, no quote could be made: ${message}`);
      }
    }
  }

  async #quoteOpen(tx: SepTransactionRow, d: { operation_id: string; tx_hash: string; from_account: string; amount_usdc: string }): Promise<void> {
    let payout = await getPayoutByReference(this.#o.db, tx.account, tx.id);
    if (!payout) {
      const customer = await this.#o.customers.find(tx.account, { id: tx.customerId ?? "" });
      if (!customer || customer.bankNumber === null || customer.bankAccountNumber === null) {
        throw new SepError("customer_info_needed", "the customer no longer has a bank account");
      }
      const quote = await this.#o.quotes.createQuote({
        sellUsdc: BigInt(d.amount_usdc),
        bankCode: customer.bankNumber,
        accountNumber: customer.bankAccountNumber,
        account: tx.account,
      });
      payout = await this.#o.quotes.createPayout({ quoteId: quote.id, reference: tx.id, account: tx.account, ...(tx.openMuxId === null ? {} : { muxId: tx.openMuxId }) });
    }
    const funded = payout;
    const applied = await withTransaction(this.#o.db, async (client) => {
      const update = await client.query(
        `update payouts set status = 'funded', deposit_tx = $2, deposit_from = $3, updated_at = now() where id = $1 and status = 'awaiting_funds'`,
        [funded.id, d.tx_hash, d.from_account],
      );
      if (update.rowCount !== 1) {
        // The payout made for this withdrawal can no longer take the payment (it expired while the quote
        // waited out an outage, say). Matching the deposit to it would keep the USDC with nobody paid: return it.
        const reason = `the payout for this withdrawal is ${funded.status === "awaiting_funds" ? "no longer waiting for funds" : funded.status}`;
        await client.query("update deposits set disposition = 'refund_due', reason = $2 where operation_id = $1 and disposition = 'awaiting_quote'", [d.operation_id, reason]);
        await client.query("update sep_transactions set closed_reason = $2, updated_at = now() where id = $1", [tx.id, `refunded: ${reason}`]);
        return false;
      }
      await client.query("update deposits set disposition = 'matched', payout_id = $2 where operation_id = $1 and disposition = 'awaiting_quote'", [d.operation_id, funded.id]);
      await client.query("update sep_transactions set payout_id = $2, updated_at = now() where id = $1 and payout_id is null", [tx.id, funded.id]);
      return true;
    });
    this.#o.log?.(
      applied
        ? `${tx.id}: quoted the ${formatUnits(BigInt(d.amount_usdc), USDC_DECIMALS)} USDC received; payout ${funded.id} funded`
        : `${tx.id}: payout ${funded.id} can no longer be funded (${funded.status}); refunding the payment`,
    );
  }

  /**
   * SEP-24: opens a withdrawal the user completes in the anchor's form.
   * Returns the transaction and the one-time token for the form link; only a
   * hash of the token is stored.
   */
  async startInteractive(account: string, input: { lang?: string }): Promise<{ tx: SepTransactionRow; token: string }> {
    const token = randomBytes(32).toString("base64url");
    const expires = new Date(this.#now().getTime() + (this.#o.formTtlSeconds ?? 1800) * 1000);
    const { rows } = await this.#o.db.query(
      `insert into sep_transactions (id, protocol, kind, account, form_token_sha256, form_expires_at, lang)
       values ($1, 'sep24', 'withdrawal', $2, $3, $4, $5) returning *`,
      [newId("tx", this.#now().getTime()), account, sha256(token), expires, input.lang ?? null],
    );
    return { tx: toTx(rows[0] as Row), token };
  }

  /** The SEP-24 transaction a form link belongs to, if the token is right and still usable. */
  async formTransaction(id: string, token: string): Promise<SepTransactionRow> {
    const tx = await this.#row(id);
    if (!tx || tx.protocol !== "sep24" || tx.formTokenSha256 === null) throw new SepError("transaction_not_found", "transaction not found");
    const given = sha256(token);
    if (!timingSafeEqual(given, tx.formTokenSha256)) throw new SepError("transaction_not_found", "transaction not found");
    if (tx.payoutId !== null) throw new SepError("form_used", "this withdrawal has already been set up; return to your wallet");
    if (tx.formExpiresAt === null || tx.formExpiresAt.getTime() <= this.#now().getTime()) {
      throw new SepError("form_expired", "this link has expired; start the withdrawal again from your wallet");
    }
    return tx;
  }

  /**
   * Completes the SEP-24 form: quotes the naira for the named bank account
   * (the bank confirms the account name first) and opens the payout. The
   * transaction then waits for the wallet's USDC, like any payout.
   */
  async completeInteractive(id: string, token: string, input: { bankCode: string; accountNumber: string; amountKobo: bigint }): Promise<SepView> {
    const tx = await this.formTransaction(id, token);
    if (input.amountKobo < MIN_PAYOUT_KOBO || input.amountKobo > MAX_PAYOUT_KOBO) {
      throw new SepError("invalid_request", `amount must be between ₦${formatUnits(MIN_PAYOUT_KOBO, 2)} and ₦${formatUnits(MAX_PAYOUT_KOBO, 2)}`);
    }
    const quote = await this.#o.quotes.createQuote({ amountKobo: input.amountKobo, bankCode: input.bankCode, accountNumber: input.accountNumber, account: tx.account });
    const payout = await this.#o.quotes.createPayout({ quoteId: quote.id, reference: tx.id, account: tx.account });
    return withTransaction(this.#o.db, async (client) => {
      const { rows } = await client.query(
        "update sep_transactions set payout_id = $2, form_expires_at = now(), updated_at = now() where id = $1 and payout_id is null returning *",
        [tx.id, payout.id],
      );
      if (!rows[0]) throw new SepError("form_used", "this withdrawal has already been set up; return to your wallet");
      return { tx: toTx(rows[0] as Row), payout, quote };
    });
  }

  /** One of the caller's transactions of this protocol, with its payout. Anyone else's reads as missing. */
  async get(account: string, protocol: SepProtocol, id: string): Promise<SepView> {
    const tx = await this.#row(id);
    if (!tx || tx.account !== account || tx.protocol !== protocol) throw new SepError("transaction_not_found", "transaction not found");
    return this.view(tx);
  }

  /**
   * SEP-6/SEP-24 GET /transaction: one of the caller's transactions by its id, the Stellar payment
   * that funded it, or the bank's reference for the naira transfer. Anyone else's reads as missing.
   */
  async find(account: string, protocol: SepProtocol, by: { id?: string; stellarTransactionId?: string; externalTransactionId?: string }): Promise<SepView> {
    if (by.id !== undefined) return this.get(account, protocol, by.id);
    const { rows } = await this.#o.db.query(
      `select t.* from sep_transactions t left join payouts p on p.id = t.payout_id
        where t.account = $1 and t.protocol = $2
          and (($3::text is not null and (p.deposit_tx = $3
                 or exists (select 1 from deposits d where d.sep_transaction_id = t.id and d.tx_hash = $3)))
            or ($4::text is not null and (p.bank_reference = $4 or p.bank_transfer_id = $4)))
        order by t.created_at desc limit 1`,
      [account, protocol, by.stellarTransactionId ?? null, by.externalTransactionId ?? null],
    );
    if (!rows[0]) throw new SepError("transaction_not_found", "transaction not found");
    return this.view(toTx(rows[0] as Row));
  }

  /** The SEP-24 transaction a form link points at, for the form's own pages. */
  async publicView(id: string): Promise<SepView | null> {
    const tx = await this.#row(id);
    return tx ? this.view(tx) : null;
  }

  async list(account: string, protocol: SepProtocol, options: { limit?: number; noOlderThan?: Date; kinds?: readonly SepKind[] } = {}): Promise<SepView[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const { rows } = await this.#o.db.query(
      `select * from sep_transactions where account = $1 and protocol = $2
         and ($3::timestamptz is null or created_at >= $3) and ($4::text[] is null or kind = any($4))
       order by created_at desc limit $5`,
      [account, protocol, options.noOlderThan ?? null, options.kinds ?? null, limit],
    );
    const txs = rows.map((r) => toTx(r as Row));
    // Three queries for the whole page, not two per transaction.
    const payoutIds = txs.map((t) => t.payoutId).filter((id): id is string => id !== null);
    const payouts = new Map<string, PayoutRow>();
    const quotes = new Map<string, QuoteRow>();
    if (payoutIds.length) {
      const found = await this.#o.db.query("select * from payouts where id = any($1)", [payoutIds]);
      for (const r of found.rows) payouts.set(String((r as Row)["id"]), toPayout(r as Row));
      const quoteIds = [...payouts.values()].map((p) => p.quoteId);
      const q = await this.#o.db.query("select * from quotes where id = any($1)", [quoteIds]);
      for (const r of q.rows) quotes.set(String((r as Row)["id"]), toQuote(r as Row));
    }
    const openIds = txs.filter((t) => t.payoutId === null && t.openMuxId !== null).map((t) => t.id);
    const deposits = new Map<string, OpenDeposit>();
    if (openIds.length) {
      const d = await this.#o.db.query<{ sep_transaction_id: string; amount_usdc: string; tx_hash: string; disposition: OpenDeposit["disposition"]; reason: string | null; refund_tx: string | null }>(
        `select distinct on (sep_transaction_id) sep_transaction_id, amount_usdc, tx_hash, disposition, reason, refund_tx
           from deposits where sep_transaction_id = any($1)
          order by sep_transaction_id, (disposition in ('awaiting_quote', 'matched')) desc, received_at desc`,
        [openIds],
      );
      for (const r of d.rows) {
        deposits.set(r.sep_transaction_id, { amountUsdc: BigInt(r.amount_usdc), txHash: r.tx_hash, disposition: r.disposition, reason: r.reason, refundTx: r.refund_tx });
      }
    }
    return txs.map((tx): SepView => {
      if (tx.payoutId === null) {
        return tx.openMuxId === null ? { tx, payout: null, quote: null } : { tx, payout: null, quote: null, deposit: deposits.get(tx.id) ?? null };
      }
      const payout = payouts.get(tx.payoutId) ?? null;
      return { tx, payout, quote: payout ? (quotes.get(payout.quoteId) ?? null) : null };
    });
  }

  async view(tx: SepTransactionRow): Promise<SepView> {
    if (tx.payoutId === null) {
      if (tx.openMuxId === null) return { tx, payout: null, quote: null };
      const { rows } = await this.#o.db.query<{ amount_usdc: string; tx_hash: string; disposition: OpenDeposit["disposition"]; reason: string | null; refund_tx: string | null }>(
        `select amount_usdc, tx_hash, disposition, reason, refund_tx from deposits where sep_transaction_id = $1
         order by (disposition in ('awaiting_quote', 'matched')) desc, received_at desc limit 1`,
        [tx.id],
      );
      const d = rows[0];
      return {
        tx,
        payout: null,
        quote: null,
        deposit: d ? { amountUsdc: BigInt(d.amount_usdc), txHash: d.tx_hash, disposition: d.disposition, reason: d.reason, refundTx: d.refund_tx } : null,
      };
    }
    const payout = await getPayout(this.#o.db, tx.payoutId);
    const quote = payout ? await getQuote(this.#o.db, payout.quoteId) : null;
    return { tx, payout, quote };
  }

  async #row(id: string): Promise<SepTransactionRow | null> {
    if (!/^tx_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return null;
    const { rows } = await this.#o.db.query("select * from sep_transactions where id = $1", [id]);
    return rows[0] ? toTx(rows[0] as Row) : null;
  }

  async #accepted(account: string, type: CustomerType): Promise<CustomerRow> {
    const customer = await this.#o.customers.find(account, { type });
    if (!customer || customer.status === "NEEDS_INFO") throw new SepError("customer_info_needed", `complete the ${type} customer first (SEP-12)`, type);
    if (customer.status !== "ACCEPTED") throw new SepError("customer_not_accepted", `the ${type} customer was not accepted`, type);
    return customer;
  }

  async #customerById(account: string, id: string, type: CustomerType): Promise<CustomerRow> {
    let customer: CustomerRow | null;
    try {
      customer = await this.#o.customers.find(account, { id });
    } catch {
      customer = null;
    }
    if (!customer || customer.type !== type) throw new SepError("customer_info_needed", `${type === "sep31-sender" ? "sender_id" : "receiver_id"} must be a ${type} customer of this account`, type);
    if (customer.status !== "ACCEPTED") throw new SepError("customer_not_accepted", `customer ${id} was not accepted`, type);
    return customer;
  }
}

// ------------------------------------------------------------- JSON bodies

/** Payout states mapped to SEP transaction statuses. Only `paid` is completed. */
export function sepStatus(protocol: SepProtocol, view: Pick<SepView, "tx" | "payout" | "deposit">, now: Date = new Date()): string {
  const { tx, payout } = view;
  if (!payout && tx.openMuxId !== null) {
    const d = view.deposit;
    if (d?.disposition === "refunded") return "refunded";
    if (d && d.disposition !== "matched") return "pending_anchor";
    if (tx.openDeadline !== null && tx.openDeadline.getTime() <= now.getTime()) return "expired";
    return "pending_user_transfer_start";
  }
  if (!payout) {
    if (tx.formExpiresAt !== null && tx.formExpiresAt.getTime() <= now.getTime()) return "expired";
    return "incomplete";
  }
  const map: Record<PayoutStatus, string> = {
    awaiting_funds: protocol === "sep31" ? "pending_sender" : "pending_user_transfer_start",
    funded: "pending_anchor",
    settled: "pending_anchor",
    paying_bank: "pending_external",
    paid: "completed",
    refunding: "pending_anchor",
    refunded: "refunded",
    expired: "expired",
    needs_support: "error",
  };
  return map[payout.status];
}

export interface BodyContext {
  readonly usdcAsset: string;
  readonly anchorAccount: string;
  readonly baseUrl: string;
  readonly now?: Date;
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const naira = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);

/** One transaction in the shape SEP-6, SEP-24 and SEP-31 share, with each protocol's own payment fields. */
export function transactionBody(view: SepView, ctx: BodyContext) {
  const { tx, payout, quote } = view;
  const status = sepStatus(tx.protocol, view, ctx.now);
  const base = {
    id: tx.id,
    kind: tx.kind,
    status,
    more_info_url: `${ctx.baseUrl}/transactions/${tx.id}`,
    started_at: tx.createdAt.toISOString(),
    updated_at: (payout?.updatedAt ?? tx.updatedAt).toISOString(),
    completed_at: status === "completed" && payout ? payout.updatedAt.toISOString() : null,
    ...(tx.closedReason ? { message: tx.closedReason } : payout?.failure ? { message: payout.failure } : {}),
  };
  if ((!payout || !quote) && tx.openMuxId !== null) {
    // An open SEP-6 withdrawal: where to pay, and what arrived, until the quote is made.
    const d = view.deposit;
    return {
      ...base,
      from: tx.account,
      withdraw_anchor_account: ctx.anchorAccount,
      withdraw_memo_type: "id",
      withdraw_memo: tx.openMuxId.toString(),
      ...(d ? { amount_in: usdc(d.amountUsdc), amount_in_asset: ctx.usdcAsset, stellar_transaction_id: d.txHash } : {}),
      ...(d?.reason ? { message: d.reason } : {}),
      ...(d?.disposition === "refunded" && d.refundTx
        ? { refunds: { amount_refunded: usdc(d.amountUsdc), amount_fee: "0", payments: [{ id: d.refundTx, id_type: "stellar", amount: usdc(d.amountUsdc), fee: "0" }] } }
        : {}),
      payline: { open_until: tx.openDeadline?.toISOString() ?? null, rate: "fixed when the USDC arrives" },
    };
  }
  if (!payout || !quote) return tx.protocol === "sep31" ? base : { ...base, from: tx.account };

  const paid = {
    amount_in: usdc(quote.totalUsdc),
    amount_in_asset: ctx.usdcAsset,
    amount_out: naira(quote.amountKobo),
    amount_out_asset: "iso4217:NGN",
    amount_fee: usdc(quote.feeUsdc),
    amount_fee_asset: ctx.usdcAsset,
    fee_details: {
      total: usdc(quote.feeUsdc),
      asset: ctx.usdcAsset,
      details: [{ name: "Payline fee", description: "A percentage of the USDC paid for the naira, never inside the rate", amount: usdc(quote.feeUsdc) }],
    },
    ...(tx.sep38QuoteId ? { quote_id: tx.sep38QuoteId } : {}),
    stellar_transaction_id: payout.depositTx,
    external_transaction_id: payout.bankReference ?? payout.bankTransferId,
    ...(payout.status === "refunded" && payout.refundTx
      ? {
          refunds: {
            amount_refunded: usdc(quote.totalUsdc),
            amount_fee: "0",
            payments: [{ id: payout.refundTx, id_type: "stellar", amount: usdc(quote.totalUsdc), fee: "0" }],
          },
        }
      : {}),
    payline: {
      bank: { code: quote.bankCode, name: quote.bankName, account_number: maskAccount(quote.accountNumber), account_name: quote.accountName },
      executed_rate: formatUnits(quote.executedRate, 7, 7),
      reference_rate: formatUnits(quote.referenceRate, 7, 7),
      reference_date: quote.referenceDate,
      gap_bps: quote.gapBps,
      receipt_tx: payout.recordTx,
      funds_deadline: payout.fundsDeadline.toISOString(),
    },
  };
  const memo = payout.muxId.toString();
  if (tx.protocol === "sep31") {
    return { ...base, ...paid, stellar_account_id: ctx.anchorAccount, stellar_memo_type: "id", stellar_memo: memo };
  }
  return {
    ...base,
    ...paid,
    from: payout.depositFrom ?? tx.account,
    to: maskAccount(quote.accountNumber),
    withdraw_anchor_account: ctx.anchorAccount,
    withdraw_memo_type: "id",
    withdraw_memo: memo,
  };
}
