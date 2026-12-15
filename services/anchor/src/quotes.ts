import { Account, MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import type { Bank, BankRail } from "@payline/bank-rail";
import { bankRef, type ReferenceRate } from "@payline/shared";
import type { Db } from "./db/index.js";
import { newId } from "@payline/shared";
import { priceNairaPayout } from "./pricing.js";
import { getPayoutByReference, getQuote, toPayout, toQuote, type PayoutRow, type QuoteRow } from "./store.js";

export class QuoteError extends Error {
  override readonly name = "QuoteError";
  constructor(
    readonly code: "unknown_bank" | "quote_not_found" | "quote_expired" | "quote_used" | "reference_conflict" | "invalid_refund_address" | "invalid_reference",
    message: string,
  ) {
    super(message);
  }
}

export interface QuoteServiceOptions {
  readonly db: Db;
  readonly rail: BankRail;
  /** Returns the CBN reference rate; the caller decides caching. */
  readonly referenceRate: () => Promise<ReferenceRate>;
  readonly bankRefSecret: string;
  /** The anchor's G account; each payout's deposit address is muxed onto it. */
  readonly anchorAccount: string;
  readonly spreadBps: number;
  /** Must equal the contract's fee_bps; checked at startup. */
  readonly feeBps: number;
  readonly quoteTtlSeconds: number;
  readonly now?: () => Date;
  /** How long the bank list is cached. */
  readonly bankCacheMs?: number;
}

const REFERENCE = /^[A-Za-z0-9_.:-]{1,64}$/;

export class QuoteService {
  readonly #o: QuoteServiceOptions;
  #banks: { at: number; byCode: Map<string, Bank> } | undefined;

  constructor(options: QuoteServiceOptions) {
    if (!StrKey.isValidEd25519PublicKey(options.anchorAccount)) throw new Error("anchorAccount must be a G... address");
    if (options.quoteTtlSeconds < 60 || options.quoteTtlSeconds > 3600) throw new Error("quote TTL must be 60 to 3600 seconds");
    this.#o = options;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  async bank(code: string): Promise<Bank> {
    const ttl = this.#o.bankCacheMs ?? 3_600_000;
    const now = Date.now();
    if (!this.#banks || now - this.#banks.at > ttl) {
      const banks = await this.#o.rail.listBanks();
      this.#banks = { at: now, byCode: new Map(banks.map((b) => [b.code, b])) };
    }
    const bank = this.#banks.byCode.get(code);
    if (!bank) throw new QuoteError("unknown_bank", `bank code ${code} is not on the provider's bank list`);
    return bank;
  }

  /**
   * A firm quote for paying `amountKobo` to one bank account. It moves no money.
   * The account name comes from the bank before any money moves; the transfer
   * later uses this exact name.
   */
  async createQuote(input: { amountKobo: bigint; bankCode: string; accountNumber: string; account?: string }): Promise<QuoteRow> {
    const bank = await this.bank(input.bankCode);
    const account = await this.#o.rail.resolveAccount(input.bankCode, input.accountNumber);
    const reference = await this.#o.referenceRate();
    const price = priceNairaPayout({
      amountKobo: input.amountKobo,
      referenceRate: reference.rate,
      spreadBps: this.#o.spreadBps,
      feeBps: this.#o.feeBps,
    });
    const now = this.#now();
    const { rows } = await this.#o.db.query(
      `insert into quotes (id, amount_kobo, pay_usdc, fee_usdc, total_usdc, offered_rate, executed_rate,
         reference_rate, reference_date, reference_sha256, gap_bps, spread_bps, fee_bps,
         bank_code, bank_name, account_number, account_name, bank_ref, expires_at, created_at, account)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       returning *`,
      [
        newId("qt", now.getTime()),
        price.amountKobo.toString(),
        price.payUsdc.toString(),
        price.feeUsdc.toString(),
        price.totalUsdc.toString(),
        price.offeredRate.toString(),
        price.executedRate.toString(),
        price.referenceRate.toString(),
        reference.rateDate,
        reference.sourceSha256,
        price.gapBps,
        this.#o.spreadBps,
        this.#o.feeBps,
        input.bankCode,
        bank.name,
        input.accountNumber,
        account.accountName,
        bankRef(this.#o.bankRefSecret, input.bankCode, input.accountNumber),
        new Date(now.getTime() + this.#o.quoteTtlSeconds * 1000),
        now,
        input.account ?? null,
      ],
    );
    return toQuote(rows[0] as Record<string, unknown>);
  }

  /**
   * Turns a quote into a payout with its own deposit address. `reference` is
   * the caller's idempotency key: repeating the call returns the same payout.
   */
  async createPayout(input: { quoteId: string; reference: string; refundTo?: string; account?: string }): Promise<PayoutRow> {
    if (!REFERENCE.test(input.reference)) {
      throw new QuoteError("invalid_reference", "reference must be 1 to 64 letters, digits or _ . : -");
    }
    if (input.refundTo !== undefined && !StrKey.isValidEd25519PublicKey(input.refundTo)) {
      throw new QuoteError("invalid_refund_address", "refund_to must be a G... Stellar address");
    }

    const account = input.account ?? null;
    const existing = await getPayoutByReference(this.#o.db, account, input.reference);
    if (existing) return sameRequest(existing, input);

    const quote = await getQuote(this.#o.db, input.quoteId);
    // Another account's quote is reported as missing, never as someone else's.
    if (!quote || quote.account !== account) throw new QuoteError("quote_not_found", `quote ${input.quoteId} does not exist`);
    if (quote.expiresAt.getTime() <= this.#now().getTime()) throw new QuoteError("quote_expired", `quote ${quote.id} has expired`);

    const { rows: seq } = await this.#o.db.query<{ id: string }>("select nextval('payout_mux_id')::text as id");
    const muxId = BigInt(seq[0]?.id ?? "");
    const depositAddress = new MuxedAccount(new Account(this.#o.anchorAccount, "0"), muxId.toString()).accountId();

    const { rows } = await this.#o.db.query(
      `insert into payouts (id, mux_id, quote_id, reference, deposit_address, funds_deadline, refund_to, account)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict do nothing
       returning *`,
      [newId("po", this.#now().getTime()), muxId.toString(), quote.id, input.reference, depositAddress, quote.expiresAt, input.refundTo ?? null, account],
    );
    if (rows[0]) return toPayout(rows[0] as Record<string, unknown>);

    // Lost a race: either the same reference (idempotent repeat) or the quote was taken.
    const raced = await getPayoutByReference(this.#o.db, account, input.reference);
    if (raced) return sameRequest(raced, input);
    throw new QuoteError("quote_used", `quote ${quote.id} already has a payout`);
  }
}

function sameRequest(existing: PayoutRow, input: { quoteId: string; refundTo?: string }): PayoutRow {
  if (existing.quoteId !== input.quoteId || existing.refundTo !== (input.refundTo ?? null)) {
    throw new QuoteError("reference_conflict", `reference ${existing.reference} was already used for a different payout`);
  }
  return existing;
}
