import { big, type Queryable } from "./db/index.js";

export type PayoutStatus =
  | "awaiting_funds"
  | "funded"
  | "settled"
  | "paying_bank"
  | "paid"
  | "refunding"
  | "refunded"
  | "expired"
  | "needs_support";

/** The only moves a payout may make. Anything else is a bug and is refused. */
export const TRANSITIONS: Readonly<Record<PayoutStatus, readonly PayoutStatus[]>> = {
  awaiting_funds: ["funded", "expired"],
  funded: ["settled", "refunding", "needs_support"],
  settled: ["paying_bank", "refunding", "needs_support"],
  paying_bank: ["paid", "refunding", "needs_support"],
  refunding: ["refunded", "needs_support"],
  paid: [],
  refunded: [],
  expired: [],
  // Only by an operator (support.ts): back to the step it stopped in, or on to refunding.
  needs_support: ["funded", "settled", "paying_bank", "refunding"],
};

export interface QuoteRow {
  readonly id: string;
  /** payout: a fixed naira amount plus fee; payroll: an exact USDC naira leg, no fee. */
  readonly kind: "payout" | "payroll";
  readonly amountKobo: bigint;
  readonly payUsdc: bigint;
  readonly feeUsdc: bigint;
  readonly totalUsdc: bigint;
  readonly offeredRate: bigint;
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly referenceSha256: string;
  readonly gapBps: number;
  /** The price oracles' naira per USDC when the quote was offered; null before the rate guard. */
  readonly oracleRate: bigint | null;
  readonly spreadBps: number;
  readonly feeBps: number;
  readonly bankCode: string;
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountName: string;
  readonly bankRef: Buffer;
  readonly expiresAt: Date;
  readonly account: string | null;
  readonly createdAt: Date;
}

export interface PayoutRow {
  readonly id: string;
  readonly muxId: bigint;
  readonly quoteId: string;
  readonly reference: string;
  readonly status: PayoutStatus;
  readonly depositAddress: string;
  readonly fundsDeadline: Date;
  readonly refundTo: string | null;
  readonly depositTx: string | null;
  readonly depositFrom: string | null;
  readonly recordTx: string | null;
  readonly bankProvider: string | null;
  readonly bankTransferId: string | null;
  /** The reference the bank transfer was sent with; null for transfers sent with the payout id. */
  readonly transferRef: string | null;
  readonly bankStatus: string | null;
  readonly bankReference: string | null;
  readonly refundTx: string | null;
  readonly feeTx: string | null;
  readonly failure: string | null;
  readonly account: string | null;
  /** The wallet whose plain (unmuxed) transfer funds this payout (x402), or null. */
  readonly expectedPayer: string | null;
  /** The settled x402 transaction that funds this payout, once the owner has named it. */
  readonly expectedTx: string | null;
  /** Tries of the current step that hit passing trouble, and when the next may start. */
  readonly attempts: number;
  readonly nextAttemptAt: Date | null;
  readonly lastError: string | null;
  /** For needs_support: the status it stopped in. */
  readonly supportFrom: PayoutStatus | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A bank account checked with the bank, known on-chain only by its bank_ref. */
export interface BankAccountRow {
  readonly bankRef: Buffer;
  readonly bankCode: string;
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountName: string;
  readonly checkedAt: Date;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string => String(v);
const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const date = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const isoDate = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export function toQuote(r: Row): QuoteRow {
  return {
    id: str(r["id"]),
    kind: r["kind"] === "payroll" ? "payroll" : "payout",
    amountKobo: big(r["amount_kobo"]),
    payUsdc: big(r["pay_usdc"]),
    feeUsdc: big(r["fee_usdc"]),
    totalUsdc: big(r["total_usdc"]),
    offeredRate: big(r["offered_rate"]),
    executedRate: big(r["executed_rate"]),
    referenceRate: big(r["reference_rate"]),
    referenceDate: isoDate(r["reference_date"]),
    referenceSha256: str(r["reference_sha256"]),
    gapBps: Number(r["gap_bps"]),
    oracleRate: r["oracle_rate"] === null || r["oracle_rate"] === undefined ? null : big(r["oracle_rate"]),
    spreadBps: Number(r["spread_bps"]),
    feeBps: Number(r["fee_bps"]),
    bankCode: str(r["bank_code"]),
    bankName: str(r["bank_name"]),
    accountNumber: str(r["account_number"]),
    accountName: str(r["account_name"]),
    bankRef: r["bank_ref"] as Buffer,
    expiresAt: date(r["expires_at"]),
    account: optStr(r["account"]),
    createdAt: date(r["created_at"]),
  };
}

/** A firm SEP-38 price not yet tied to a bank account (see migration 005). */
export interface Sep38QuoteRow {
  readonly id: string;
  readonly account: string;
  readonly context: "sep6" | "sep31";
  readonly amountKobo: bigint;
  readonly payUsdc: bigint;
  readonly feeUsdc: bigint;
  readonly totalUsdc: bigint;
  readonly offeredRate: bigint;
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly referenceSha256: string;
  readonly gapBps: number;
  readonly spreadBps: number;
  readonly feeBps: number;
  readonly expiresAt: Date;
  /** The ordinary quote it became once a bank account was named, or null. */
  readonly boundQuoteId: string | null;
  readonly createdAt: Date;
}

export function toSep38Quote(r: Row): Sep38QuoteRow {
  return {
    id: str(r["id"]),
    account: str(r["account"]),
    context: r["context"] === "sep31" ? "sep31" : "sep6",
    amountKobo: big(r["amount_kobo"]),
    payUsdc: big(r["pay_usdc"]),
    feeUsdc: big(r["fee_usdc"]),
    totalUsdc: big(r["total_usdc"]),
    offeredRate: big(r["offered_rate"]),
    executedRate: big(r["executed_rate"]),
    referenceRate: big(r["reference_rate"]),
    referenceDate: isoDate(r["reference_date"]),
    referenceSha256: str(r["reference_sha256"]),
    gapBps: Number(r["gap_bps"]),
    spreadBps: Number(r["spread_bps"]),
    feeBps: Number(r["fee_bps"]),
    expiresAt: date(r["expires_at"]),
    boundQuoteId: optStr(r["bound_quote_id"]),
    createdAt: date(r["created_at"]),
  };
}

export async function getSep38Quote(db: Queryable, id: string): Promise<Sep38QuoteRow | null> {
  const { rows } = await db.query("select * from sep38_quotes where id = $1", [id]);
  return rows[0] ? toSep38Quote(rows[0] as Row) : null;
}

export function toBankAccount(r: Row): BankAccountRow {
  return {
    bankRef: r["bank_ref"] as Buffer,
    bankCode: str(r["bank_code"]),
    bankName: str(r["bank_name"]),
    accountNumber: str(r["account_number"]),
    accountName: str(r["account_name"]),
    checkedAt: date(r["checked_at"]),
  };
}

export function toPayout(r: Row): PayoutRow {
  return {
    id: str(r["id"]),
    muxId: big(r["mux_id"]),
    quoteId: str(r["quote_id"]),
    reference: str(r["reference"]),
    status: str(r["status"]) as PayoutStatus,
    depositAddress: str(r["deposit_address"]),
    fundsDeadline: date(r["funds_deadline"]),
    refundTo: optStr(r["refund_to"]),
    depositTx: optStr(r["deposit_tx"]),
    depositFrom: optStr(r["deposit_from"]),
    recordTx: optStr(r["record_tx"]),
    bankProvider: optStr(r["bank_provider"]),
    bankTransferId: optStr(r["bank_transfer_id"]),
    transferRef: optStr(r["transfer_ref"]),
    bankStatus: optStr(r["bank_status"]),
    bankReference: optStr(r["bank_reference"]),
    refundTx: optStr(r["refund_tx"]),
    feeTx: optStr(r["fee_tx"]),
    failure: optStr(r["failure"]),
    account: optStr(r["account"]),
    expectedPayer: optStr(r["expected_payer"]),
    expectedTx: optStr(r["expected_tx"]),
    attempts: Number(r["attempts"] ?? 0),
    nextAttemptAt: r["next_attempt_at"] === null || r["next_attempt_at"] === undefined ? null : date(r["next_attempt_at"]),
    lastError: optStr(r["last_error"]),
    supportFrom: (optStr(r["support_from"]) as PayoutStatus | null) ?? null,
    createdAt: date(r["created_at"]),
    updatedAt: date(r["updated_at"]),
  };
}

export async function getQuote(db: Queryable, id: string): Promise<QuoteRow | null> {
  const { rows } = await db.query("select * from quotes where id = $1", [id]);
  return rows[0] ? toQuote(rows[0] as Row) : null;
}

export async function getPayout(db: Queryable, id: string): Promise<PayoutRow | null> {
  const { rows } = await db.query("select * from payouts where id = $1", [id]);
  return rows[0] ? toPayout(rows[0] as Row) : null;
}

export async function getPayoutByReference(db: Queryable, account: string | null, reference: string): Promise<PayoutRow | null> {
  const { rows } = await db.query("select * from payouts where coalesce(account, '') = coalesce($1, '') and reference = $2", [account, reference]);
  return rows[0] ? toPayout(rows[0] as Row) : null;
}

export type ArmResult =
  | { readonly kind: "armed"; readonly payout: PayoutRow }
  /** The payout is armed for another wallet. */
  | { readonly kind: "other_payer" }
  /** This wallet already has another armed payout waiting for funds. */
  | { readonly kind: "payer_busy" }
  /** The payout no longer waits for funds, or its deadline has passed. */
  | { readonly kind: "closed" };

/**
 * Names the wallet whose plain transfer funds a payout (x402). Idempotent for
 * the same wallet. Only a payout still waiting for funds, before its deadline,
 * can be armed, and a wallet can have one armed payout waiting at a time.
 */
export async function armPayout(db: Queryable, id: string, payer: string, now: Date = new Date()): Promise<ArmResult> {
  try {
    const { rows } = await db.query(
      `update payouts set expected_payer = $2, payer_set_at = coalesce(payer_set_at, $3), updated_at = now()
       where id = $1 and status = 'awaiting_funds' and funds_deadline > $3 and coalesce(expected_payer, $2) = $2
       returning *`,
      [id, payer, now],
    );
    if (rows[0]) return { kind: "armed", payout: toPayout(rows[0] as Row) };
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return { kind: "payer_busy" };
    throw error;
  }
  const current = await getPayout(db, id);
  if (current && current.status === "awaiting_funds" && current.expectedPayer !== null && current.expectedPayer !== payer) return { kind: "other_payer" };
  return { kind: "closed" };
}

/**
 * Names the settled transaction that funds an armed payout, so the watcher
 * matches it exactly and the wallet may arm its next payout at once. Allowed
 * while the payout waits for funds (a late transfer is still refunded by the
 * watcher); idempotent for the same transaction.
 */
export async function nameTransaction(db: Queryable, id: string, payer: string, txHash: string): Promise<PayoutRow | null> {
  try {
    const { rows } = await db.query(
      `update payouts set expected_tx = $3, updated_at = now()
       where id = $1 and expected_payer = $2 and status = 'awaiting_funds' and coalesce(expected_tx, $3) = $3
       returning *`,
      [id, payer, txHash],
    );
    return rows[0] ? toPayout(rows[0] as Row) : null;
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return null; // named for another payout
    throw error;
  }
}

/** Disarms a payout that is still waiting for funds (the x402 settlement failed). Returns whether it was armed. */
export async function disarmPayout(db: Queryable, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `update payouts set expected_payer = null, payer_set_at = null, expected_tx = null, updated_at = now()
     where id = $1 and status = 'awaiting_funds' and expected_payer is not null`,
    [id],
  );
  return rowCount === 1;
}

export class TransitionError extends Error {
  override readonly name = "TransitionError";
}

/** Columns a transition may set besides the status. */
export interface PayoutChanges {
  depositTx?: string;
  depositFrom?: string;
  recordTx?: string;
  bankProvider?: string;
  bankTransferId?: string | null;
  transferRef?: string;
  bankStatus?: string;
  bankReference?: string;
  refundTx?: string;
  feeTx?: string;
  failure?: string | null;
  supportFrom?: PayoutStatus | null;
}

const COLUMN: Record<keyof PayoutChanges, string> = {
  depositTx: "deposit_tx",
  depositFrom: "deposit_from",
  recordTx: "record_tx",
  bankProvider: "bank_provider",
  bankTransferId: "bank_transfer_id",
  transferRef: "transfer_ref",
  bankStatus: "bank_status",
  bankReference: "bank_reference",
  refundTx: "refund_tx",
  feeTx: "fee_tx",
  failure: "failure",
  supportFrom: "support_from",
};

/**
 * Moves a payout from `from` to `to`, compare-and-set: it only succeeds if the
 * payout is still in `from`, so two workers can never both act on one payout.
 */
export async function transition(
  db: Queryable,
  id: string,
  from: PayoutStatus,
  to: PayoutStatus,
  changes: PayoutChanges = {},
): Promise<PayoutRow> {
  if (!TRANSITIONS[from].includes(to)) throw new TransitionError(`payout ${id}: ${from} -> ${to} is not allowed`);
  // A new step starts with no retries behind it.
  const sets = ["status = $3", "updated_at = now()", "attempts = 0", "next_attempt_at = null", "last_error = null"];
  const values: unknown[] = [id, from, to];
  for (const [key, value] of Object.entries(changes) as [keyof PayoutChanges, unknown][]) {
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${COLUMN[key]} = $${values.length}`);
  }
  const { rows } = await db.query(`update payouts set ${sets.join(", ")} where id = $1 and status = $2 returning *`, values);
  if (!rows[0]) throw new TransitionError(`payout ${id} is no longer ${from}`);
  return toPayout(rows[0] as Row);
}

/** Updates bank fields without changing the status (e.g. a newer provider status while still pending). */
export async function updateBankStatus(db: Queryable, id: string, status: PayoutStatus, bankStatus: string): Promise<void> {
  await db.query("update payouts set bank_status = $3, updated_at = now() where id = $1 and status = $2", [id, status, bankStatus]);
}

/** Payouts in `status` whose next try is due (those waiting out a retry delay are left for later). */
export async function payoutsIn(db: Queryable, status: PayoutStatus, limit = 20): Promise<PayoutRow[]> {
  const { rows } = await db.query(
    "select * from payouts where status = $1 and (next_attempt_at is null or next_attempt_at <= now()) order by updated_at limit $2",
    [status, limit],
  );
  return rows.map((r) => toPayout(r as Row));
}

/**
 * Counts one failed try of a payout's current step and holds the next one
 * back. Returns the new count. The status is left alone, and so is
 * `updated_at`: nothing about the payout changed.
 */
export async function deferPayout(db: Queryable, id: string, error: string): Promise<number> {
  const { rows } = await db.query<{ attempts: number }>(
    `update payouts set attempts = attempts + 1, last_error = $2,
       next_attempt_at = now() + make_interval(secs => least(5 * power(2, least(attempts, 10)), 600))
     where id = $1 returning attempts`,
    [id, error.slice(0, 2000)],
  );
  return rows[0]?.attempts ?? 0;
}

export async function getCursor(db: Queryable, name: string): Promise<string | null> {
  const { rows } = await db.query<{ paging_token: string }>("select paging_token from cursors where name = $1", [name]);
  return rows[0]?.paging_token ?? null;
}

export async function setCursor(db: Queryable, name: string, token: string): Promise<void> {
  await db.query(
    `insert into cursors (name, paging_token) values ($1, $2)
     on conflict (name) do update set paging_token = excluded.paging_token, updated_at = now()`,
    [name, token],
  );
}
