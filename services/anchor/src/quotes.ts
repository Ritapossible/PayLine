import { Account, MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import type { Bank, BankRail } from "@payline/bank-rail";
import { bankRef, type ReferenceRate } from "@payline/shared";
import { withTransaction, type Db, type Queryable } from "./db/index.js";
import { newId } from "@payline/shared";
import { priceAmount, pricePayrollLeg, type Price, type QuoteAmount } from "./pricing.js";
import { getPayoutByReference, getQuote, getSep38Quote, toBankAccount, toPayout, toQuote, toSep38Quote, type BankAccountRow, type PayoutRow, type QuoteRow, type Sep38QuoteRow } from "./store.js";

export class QuoteError extends Error {
  override readonly name = "QuoteError";
  constructor(
    readonly code:
      | "unknown_bank"
      | "unknown_bank_account"
      | "quote_not_found" | "quote_expired" | "quote_used" | "reference_conflict" | "invalid_refund_address" | "invalid_reference"
      | "oracle_unavailable"
      | "rate_off_oracle",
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
  /**
   * Checks a quote's rates against the price oracles the contract uses and returns
   * the oracle rate, or throws a QuoteError (see oracle-check.ts). Without it quotes are not checked.
   */
  readonly rateCheck?: (referenceRate: bigint, executedRate: bigint) => Promise<bigint>;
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

  async #bankList(): Promise<Map<string, Bank>> {
    const ttl = this.#o.bankCacheMs ?? 3_600_000;
    const now = Date.now();
    if (!this.#banks || now - this.#banks.at > ttl) {
      const banks = await this.#o.rail.listBanks();
      this.#banks = { at: now, byCode: new Map(banks.map((b) => [b.code, b])) };
    }
    return this.#banks.byCode;
  }

  async bank(code: string): Promise<Bank> {
    const bank = (await this.#bankList()).get(code);
    if (!bank) throw new QuoteError("unknown_bank", `bank code ${code} is not on the provider's bank list`);
    return bank;
  }

  /** Every bank the provider can pay, by name. Cached like bank(). */
  async banks(): Promise<readonly Bank[]> {
    return [...(await this.#bankList()).values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Asks the bank for the account name. Moves nothing and stores nothing. */
  async nameCheck(bankCode: string, accountNumber: string): Promise<{ bankName: string; accountName: string }> {
    const bank = await this.bank(bankCode);
    const resolved = await this.#o.rail.resolveAccount(bankCode, accountNumber);
    return { bankName: bank.name, accountName: resolved.accountName };
  }

  /**
   * A firm quote for paying `amountKobo` to one bank account. It moves no money.
   * The account name comes from the bank before any money moves; the transfer
   * later uses this exact name.
   */
  async createQuote(input: ({ amountKobo: bigint } | { sellUsdc: bigint }) & { bankCode: string; accountNumber: string; account?: string }): Promise<QuoteRow> {
    const bank = await this.bank(input.bankCode);
    const account = await this.#o.rail.resolveAccount(input.bankCode, input.accountNumber);
    const reference = await this.#o.referenceRate();
    const price = priceAmount("amountKobo" in input ? { buyKobo: input.amountKobo } : { sellUsdc: input.sellUsdc }, {
      referenceRate: reference.rate,
      spreadBps: this.#o.spreadBps,
      feeBps: this.#o.feeBps,
    });
    return this.#insertQuote("payout", price, reference, {
      bankCode: input.bankCode,
      bankName: bank.name,
      accountNumber: input.accountNumber,
      accountName: account.accountName,
      bankRef: bankRef(this.#o.bankRefSecret, input.bankCode, input.accountNumber),
    }, input.account ?? null);
  }

  /**
   * Checks a bank account with the bank and stores it under its bank_ref, the
   * only form in which it appears on-chain. Idempotent: the ref is fixed by the
   * bank code and account number, so registering twice cannot point a ref at a
   * different account. `account` (the SEP-10 caller) may then read it back and
   * quote payroll legs against it.
   */
  async registerBankAccount(input: { bankCode: string; accountNumber: string; account: string }): Promise<BankAccountRow> {
    const bank = await this.bank(input.bankCode);
    const resolved = await this.#o.rail.resolveAccount(input.bankCode, input.accountNumber);
    const ref = bankRef(this.#o.bankRefSecret, input.bankCode, input.accountNumber);
    const { rows } = await this.#o.db.query(
      `insert into bank_accounts (bank_ref, bank_code, bank_name, account_number, account_name)
       values ($1, $2, $3, $4, $5)
       on conflict (bank_ref) do update set bank_name = excluded.bank_name, account_name = excluded.account_name, checked_at = now()
       returning *`,
      [ref, input.bankCode, bank.name, input.accountNumber, resolved.accountName],
    );
    await this.#o.db.query("insert into bank_account_access (bank_ref, account) values ($1, $2) on conflict do nothing", [ref, input.account]);
    return toBankAccount(rows[0] as Record<string, unknown>);
  }

  /** A registered bank account, if `account` registered it; anyone else gets nothing. */
  async bankAccount(ref: Buffer, account: string): Promise<BankAccountRow | null> {
    const { rows } = await this.#o.db.query(
      `select b.* from bank_accounts b join bank_account_access a on a.bank_ref = b.bank_ref
       where b.bank_ref = $1 and a.account = $2`,
      [ref, account],
    );
    return rows[0] ? toBankAccount(rows[0] as Record<string, unknown>) : null;
  }

  /**
   * A firm quote for one payroll naira leg: exactly `sellUsdc` for naira, to a
   * bank account the caller registered. No fee (the contract charges it on the
   * gross pay). The run_payroll leg must carry this quote's id and naira
   * amount, or the anchor will not pay the bank.
   */
  async createPayrollQuote(input: { sellUsdc: bigint; bankRef: Buffer; account: string }): Promise<QuoteRow> {
    const bankAccount = await this.bankAccount(input.bankRef, input.account);
    if (!bankAccount) throw new QuoteError("unknown_bank_account", "this bank account has not been registered by this account; register it first");
    const reference = await this.#o.referenceRate();
    const price = pricePayrollLeg({ sellUsdc: input.sellUsdc, referenceRate: reference.rate, spreadBps: this.#o.spreadBps });
    return this.#insertQuote("payroll", price, reference, bankAccount, input.account);
  }

  async #insertQuote(
    kind: "payout" | "payroll",
    price: Price,
    reference: Pick<ReferenceRate, "rateDate" | "sourceSha256">,
    bank: { bankCode: string; bankName: string; accountNumber: string; accountName: string; bankRef: Buffer },
    account: string | null,
    options: { client?: Queryable; expiresAt?: Date; spreadBps?: number; feeBps?: number } = {},
  ): Promise<QuoteRow> {
    const oracleRate = await this.#o.rateCheck?.(price.referenceRate, price.executedRate);
    const now = this.#now();
    const { rows } = await (options.client ?? this.#o.db).query(
      `insert into quotes (id, amount_kobo, pay_usdc, fee_usdc, total_usdc, offered_rate, executed_rate,
         reference_rate, reference_date, reference_sha256, gap_bps, spread_bps, fee_bps,
         bank_code, bank_name, account_number, account_name, bank_ref, expires_at, created_at, account, kind, oracle_rate)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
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
        options.spreadBps ?? this.#o.spreadBps,
        kind === "payroll" ? 0 : (options.feeBps ?? this.#o.feeBps),
        bank.bankCode,
        bank.bankName,
        bank.accountNumber,
        bank.accountName,
        bank.bankRef,
        options.expiresAt ?? new Date(now.getTime() + this.#o.quoteTtlSeconds * 1000),
        now,
        account,
        kind,
        oracleRate?.toString() ?? null,
      ],
    );
    return toQuote(rows[0] as Record<string, unknown>);
  }

  /**
   * A firm SEP-38 price for a fixed naira amount before the bank account is
   * known: SEP-6 and SEP-31 name the receiver after quoting. The numbers are
   * computed exactly as createQuote computes them and are binding until
   * `expires_at`; bindQuote later ties them to one checked bank account.
   */
  async createUnboundQuote(input: { amount: QuoteAmount; account: string; context: "sep6" | "sep31" }): Promise<Sep38QuoteRow> {
    const reference = await this.#o.referenceRate();
    const price = priceAmount(input.amount, { referenceRate: reference.rate, spreadBps: this.#o.spreadBps, feeBps: this.#o.feeBps });
    // Checked now and again when the quote is tied to a bank account.
    await this.#o.rateCheck?.(price.referenceRate, price.executedRate);
    const now = this.#now();
    const { rows } = await this.#o.db.query(
      `insert into sep38_quotes (id, account, context, amount_kobo, pay_usdc, fee_usdc, total_usdc, offered_rate, executed_rate,
         reference_rate, reference_date, reference_sha256, gap_bps, spread_bps, fee_bps, expires_at, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       returning *`,
      [
        newId("sq", now.getTime()),
        input.account,
        input.context,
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
        new Date(now.getTime() + this.#o.quoteTtlSeconds * 1000),
        now,
      ],
    );
    return toSep38Quote(rows[0] as Record<string, unknown>);
  }

  /** An unbound SEP-38 quote, only for the account that asked for it. */
  async unboundQuote(id: string, account: string): Promise<Sep38QuoteRow | null> {
    const quote = await getSep38Quote(this.#o.db, id);
    return quote && quote.account === account ? quote : null;
  }

  /**
   * Ties an unbound SEP-38 quote to one bank account, checked with the bank
   * first, and returns the ordinary quote the engine pays from: same naira,
   * same USDC, same rates, same expiry. A quote binds once; binding it again,
   * or after it expired, is refused.
   */
  async bindQuote(input: { quoteId: string; account: string; bankCode: string; accountNumber: string }): Promise<QuoteRow> {
    const unbound = await this.unboundQuote(input.quoteId, input.account);
    if (!unbound) throw new QuoteError("quote_not_found", `quote ${input.quoteId} does not exist`);
    if (unbound.boundQuoteId !== null) throw new QuoteError("quote_used", `quote ${unbound.id} is already in use`);
    if (unbound.expiresAt.getTime() <= this.#now().getTime()) throw new QuoteError("quote_expired", `quote ${unbound.id} has expired`);
    const bank = await this.bank(input.bankCode);
    const resolved = await this.#o.rail.resolveAccount(input.bankCode, input.accountNumber);
    const price: Price = {
      amountKobo: unbound.amountKobo,
      payUsdc: unbound.payUsdc,
      feeUsdc: unbound.feeUsdc,
      totalUsdc: unbound.totalUsdc,
      offeredRate: unbound.offeredRate,
      executedRate: unbound.executedRate,
      referenceRate: unbound.referenceRate,
      gapBps: unbound.gapBps,
    };
    return withTransaction(this.#o.db, async (client) => {
      const quote = await this.#insertQuote(
        "payout",
        price,
        { rateDate: unbound.referenceDate, sourceSha256: unbound.referenceSha256 },
        {
          bankCode: input.bankCode,
          bankName: bank.name,
          accountNumber: input.accountNumber,
          accountName: resolved.accountName,
          bankRef: bankRef(this.#o.bankRefSecret, input.bankCode, input.accountNumber),
        },
        input.account,
        { client, expiresAt: unbound.expiresAt, spreadBps: unbound.spreadBps, feeBps: unbound.feeBps },
      );
      const bound = await client.query("update sep38_quotes set bound_quote_id = $2 where id = $1 and bound_quote_id is null", [unbound.id, quote.id]);
      if (bound.rowCount !== 1) throw new QuoteError("quote_used", `quote ${unbound.id} is already in use`);
      return quote;
    });
  }

  /**
   * Turns a quote into a payout with its own deposit address. `reference` is
   * the caller's idempotency key: repeating the call returns the same payout.
   */
  /**
   * `muxId` is for a SEP-6 withdrawal opened without an amount: the payout keeps the memo the wallet
   * already paid to (it came from the same sequence), so it is never taken from the sequence twice.
   */
  async createPayout(input: { quoteId: string; reference: string; refundTo?: string; account?: string; muxId?: bigint }): Promise<PayoutRow> {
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
    // A payroll quote carries no fee and is paid by run_payroll, never by a deposit.
    if (!quote || quote.account !== account || quote.kind !== "payout") throw new QuoteError("quote_not_found", `quote ${input.quoteId} does not exist`);
    if (quote.expiresAt.getTime() <= this.#now().getTime()) throw new QuoteError("quote_expired", `quote ${quote.id} has expired`);

    const muxId = input.muxId ?? (await this.nextMuxId());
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

  /** A fresh muxed id: a payout's deposit address and the memo id SEP wallets pay with. */
  async nextMuxId(): Promise<bigint> {
    const { rows } = await this.#o.db.query<{ id: string }>("select nextval('payout_mux_id')::text as id");
    return BigInt(rows[0]?.id ?? "");
  }
}

function sameRequest(existing: PayoutRow, input: { quoteId: string; refundTo?: string }): PayoutRow {
  if (existing.quoteId !== input.quoteId || existing.refundTo !== (input.refundTo ?? null)) {
    throw new QuoteError("reference_conflict", `reference ${existing.reference} was already used for a different payout`);
  }
  return existing;
}
