import { Horizon } from "@stellar/stellar-sdk";
import { parseUsdc } from "@payline/shared";
import { withTransaction, type Db } from "./db/index.js";
import { getCursor, setCursor, toPayout, type PayoutRow } from "./store.js";

/** One incoming payment to the anchor, already reduced to what matching needs. */
export interface IncomingPayment {
  readonly operationId: string;
  readonly pagingToken: string;
  readonly txHash: string;
  readonly from: string;
  /** The muxed id the payer sent to, or null for the plain G address. */
  readonly muxId: bigint | null;
  /**
   * The transaction's memo when it is a memo id, else null. SEP-6, SEP-24 and
   * SEP-31 wallets pay the plain G address with this memo instead of a muxed
   * address; it is the payout's muxed id.
   */
  readonly memoId: bigint | null;
  readonly amountUsdc: bigint;
  readonly receivedAt: Date;
}

export type Decision =
  | { readonly kind: "match"; readonly payoutId: string }
  | { readonly kind: "refund"; readonly payoutId: string | null; readonly reason: string }
  /** A payment for a SEP-6 withdrawal opened without an amount: it is quoted next (SepTransactions.quoteOpenDeposits). */
  | { readonly kind: "open"; readonly sepTransactionId: string };

/**
 * Decides what to do with a USDC payment to a deposit address. Only an exact
 * amount, in time, to a payout still waiting for funds is accepted. Anything
 * else goes back to the sender; nothing is kept and nothing is paid out.
 */
export function decide(payment: IncomingPayment, payout: PayoutRow | null, totalUsdc: bigint | null): Decision {
  if (payout === null || totalUsdc === null) return { kind: "refund", payoutId: null, reason: "no payout for this deposit address" };
  if (payout.status !== "awaiting_funds") return { kind: "refund", payoutId: payout.id, reason: `payout is ${payout.status}` };
  if (payment.receivedAt.getTime() > payout.fundsDeadline.getTime()) {
    return { kind: "refund", payoutId: payout.id, reason: "arrived after the funds deadline" };
  }
  if (payment.amountUsdc !== totalUsdc) {
    return { kind: "refund", payoutId: payout.id, reason: `expected exactly ${totalUsdc} units, got ${payment.amountUsdc}` };
  }
  return { kind: "match", payoutId: payout.id };
}

/** How long after a payout is armed a plain transfer from its payer is still taken as meant for it (and refunded if late). */
const ARMED_LOOKBACK = "1 day";

/**
 * Payout muxed ids come from a signed bigint sequence. A muxed id or memo id of
 * 2^63 or more (anyone can send one) names no payout, and must never reach a
 * bigint comparison: Postgres would refuse it and stop the watcher.
 */
const FIRST_UNSIGNED_ONLY = 2n ** 63n;
export const canNamePayout = (id: bigint | null): id is bigint => id !== null && id >= 0n && id < FIRST_UNSIGNED_ONLY;

const PAYOUT_SQL = `select p.*, q.total_usdc from payouts p join quotes q on q.id = p.quote_id`;

async function payoutByMuxId(tx: Pick<Db, "query">, id: bigint): Promise<Record<string, unknown> | undefined> {
  const { rows } = await tx.query(`${PAYOUT_SQL} where p.mux_id = $1 for update of p`, [id.toString()]);
  return rows[0] as Record<string, unknown> | undefined;
}

/**
 * What a payment is for, locked: a payout (`row`), an open SEP-6 withdrawal
 * (`open`), or neither. A muxed payment names its payout or open withdrawal;
 * one that names neither is a stray deposit (`row: null`, refunded). A memo id
 * that names a payout or an open withdrawal counts exactly like its muxed
 * address, and is checked before any x402 rule, so an armed payer can never
 * capture a payment meant for a withdrawal. A plain payment to the anchor's G
 * address belongs to a payout only through x402: the payout whose owner named
 * this transaction, else one armed for this sender (the one waiting for an
 * unnamed transfer first, then the most recent, so a late transfer is refunded
 * instead of kept). Any other plain payment (a top-up of the anchor) is not a
 * deposit: `row` is undefined.
 */
async function locate(
  tx: Pick<Db, "query">,
  payment: IncomingPayment,
): Promise<{ row: Record<string, unknown> | null | undefined; open: Decision | null }> {
  if (payment.muxId !== null) {
    if (!canNamePayout(payment.muxId)) return { row: null, open: null };
    const row = await payoutByMuxId(tx, payment.muxId);
    if (row) return { row, open: null };
    return { row: null, open: await openWithdrawalFor(tx, payment.muxId, payment) };
  }
  if (canNamePayout(payment.memoId)) {
    // Any other memo (an exchange's own tag on a top-up) falls through to the plain rules.
    const row = await payoutByMuxId(tx, payment.memoId);
    if (row) return { row, open: null };
    const open = await openWithdrawalFor(tx, payment.memoId, payment);
    if (open) return { row: null, open };
  }
  const named = await tx.query(`${PAYOUT_SQL} where p.expected_tx = $1 for update of p`, [payment.txHash]);
  if (named.rows[0]) return { row: named.rows[0] as Record<string, unknown>, open: null };
  const { rows } = await tx.query(
    `${PAYOUT_SQL} where p.expected_payer = $1 and p.payer_set_at > $2::timestamptz - interval '${ARMED_LOOKBACK}'
     order by (p.status = 'awaiting_funds' and p.expected_tx is null) desc, (p.status = 'awaiting_funds') desc, p.payer_set_at desc limit 2 for update of p`,
    [payment.from, payment.receivedAt],
  );
  // One wallet may be armed by two owners (each owner has its own one-at-a-time rule). A plain
  // transfer cannot say which it is for, so it goes back rather than fund either.
  const waiting = (r: unknown) => {
    const p = r as { status?: unknown; expected_tx?: unknown } | undefined;
    return p?.status === "awaiting_funds" && p.expected_tx === null;
  };
  if (waiting(rows[0]) && waiting(rows[1])) {
    return { row: null, open: { kind: "refund", payoutId: null, reason: "more than one payout is waiting for a transfer from this wallet; name the transaction" } };
  }
  return { row: rows[0] as Record<string, unknown> | undefined, open: null };
}

/**
 * A SEP-6 withdrawal opened without an amount whose memo (or muxed id) this
 * payment carries, locked, and whether it can still take a payment.
 */
async function openWithdrawalFor(tx: Pick<Db, "query">, id: bigint, payment: IncomingPayment): Promise<Decision | null> {
  const { rows } = await tx.query<{ id: string; open_deadline: Date; taken: boolean }>(
    `select t.id, t.open_deadline,
            exists (select 1 from deposits d where d.sep_transaction_id = t.id and d.disposition in ('awaiting_quote', 'matched')) as taken
       from sep_transactions t where t.open_mux_id = $1 and t.payout_id is null for update of t`,
    [id.toString()],
  );
  const open = rows[0];
  if (!open) return null;
  if (open.taken) return { kind: "refund", payoutId: null, reason: "this withdrawal has already received its payment" };
  if (payment.receivedAt.getTime() > new Date(open.open_deadline).getTime()) {
    return { kind: "refund", payoutId: null, reason: "arrived after the withdrawal expired" };
  }
  return { kind: "open", sepTransactionId: open.id };
}

/**
 * Records one payment and its decision atomically, with the cursor. Replaying
 * the same operation is a no-op (the operation id is the primary key).
 */
export async function applyPayment(db: Db, cursorName: string, payment: IncomingPayment): Promise<Decision | null> {
  return withTransaction(db, async (tx) => {
    let decision: Decision | null = null;
    // A payout with this memo takes precedence: once an open withdrawal has its payout, the memo names that.
    const { row, open } = await locate(tx, payment);
    if (row !== undefined || open !== null) {
      const payout = row ? toPayout(row) : null;
      decision =
        open ??
        (payout && payout.status === "awaiting_funds" && payout.expectedTx !== null && payout.expectedTx !== payment.txHash
          ? { kind: "refund", payoutId: payout.id, reason: "not the transaction this payout expects" }
          : decide(payment, payout, row ? BigInt(String(row["total_usdc"])) : null));

      const inserted = await tx.query(
        `insert into deposits (operation_id, tx_hash, paging_token, from_account, mux_id, amount_usdc,
           payout_id, disposition, reason, received_at, memo_id, sep_transaction_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         on conflict (operation_id) do nothing`,
        [
          payment.operationId,
          payment.txHash,
          payment.pagingToken,
          payment.from,
          payment.muxId?.toString() ?? null,
          payment.amountUsdc.toString(),
          decision.kind === "open" ? null : decision.payoutId,
          decision.kind === "match" ? "matched" : decision.kind === "open" ? "awaiting_quote" : "refund_due",
          decision.kind === "refund" ? decision.reason : null,
          payment.receivedAt,
          payment.memoId?.toString() ?? null,
          decision.kind === "open" ? decision.sepTransactionId : null,
        ],
      );
      if (inserted.rowCount === 0) {
        decision = null; // already processed
      } else if (decision.kind === "match") {
        await tx.query(
          `update payouts set status = 'funded', deposit_tx = $2, deposit_from = $3, updated_at = now()
           where id = $1 and status = 'awaiting_funds'`,
          [decision.payoutId, payment.txHash, payment.from],
        );
      }
    }
    await setCursor(tx, cursorName, payment.pagingToken);
    return decision;
  });
}

type PaymentRecord = Horizon.ServerApi.PaymentOperationRecord | Horizon.ServerApi.PathPaymentOperationRecord | Horizon.ServerApi.PathPaymentStrictSendOperationRecord;

/** A token movement inside a Soroban call, as Horizon reports it (`asset_balance_changes`). */
interface BalanceChange {
  readonly asset_type?: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly amount?: string;
  readonly destination_muxed_id?: string;
}

/**
 * Turns a Horizon record into the USDC payments it made to the anchor. A
 * classic payment gives at most one. A Soroban call (how x402 pays: a SEP-41
 * `transfer` on the USDC contract) can move tokens several times; each
 * transfer to the anchor counts, with its own id `<operation>-<n>`.
 * `pagingToken` is the cursor to save once that payment is applied: only the
 * last payment of a record moves the cursor past the record.
 */
export function toIncoming(record: Horizon.ServerApi.OperationRecord, anchor: string, usdcIssuer: string, cursorBefore = "0"): IncomingPayment[] {
  if (!record.transaction_successful) return [];
  const memoId = memoIdOf(record);
  if (record.type === "invoke_host_function") {
    const changes = ((record as { asset_balance_changes?: BalanceChange[] }).asset_balance_changes ?? []).filter(
      (c) => c.type === "transfer" && c.to === anchor && c.asset_code === "USDC" && c.asset_issuer === usdcIssuer && c.from && c.amount,
    );
    return changes.map((c, i) => ({
      operationId: changes.length === 1 ? record.id : `${record.id}-${i}`,
      pagingToken: i === changes.length - 1 ? record.paging_token : cursorBefore,
      txHash: record.transaction_hash,
      from: c.from ?? "",
      muxId: c.destination_muxed_id === undefined ? null : BigInt(c.destination_muxed_id),
      memoId,
      amountUsdc: parseUsdc(c.amount ?? "0"),
      receivedAt: new Date(record.created_at),
    }));
  }
  if (record.type !== "payment" && record.type !== "path_payment_strict_receive" && record.type !== "path_payment_strict_send") return [];
  const p = record as PaymentRecord;
  if (p.to !== anchor) return [];
  if (p.asset_type === "native" || p.asset_code !== "USDC" || p.asset_issuer !== usdcIssuer) return [];
  const muxed = (p as { to_muxed_id?: string }).to_muxed_id;
  return [
    {
      operationId: p.id,
      pagingToken: p.paging_token,
      txHash: p.transaction_hash,
      from: p.from,
      muxId: muxed === undefined ? null : BigInt(muxed),
      memoId,
      amountUsdc: parseUsdc(p.amount),
      receivedAt: new Date(p.created_at),
    },
  ];
}

/**
 * The memo id of the record's transaction, when the page was read with
 * `join=transactions` (the SDK keeps the joined transaction as
 * `transaction_attr`). Any other memo type, or no memo, is null.
 */
export function memoIdOf(record: Horizon.ServerApi.OperationRecord): bigint | null {
  const tx = (record as { transaction_attr?: { memo_type?: string; memo?: string } }).transaction_attr;
  if (tx?.memo_type !== "id" || tx.memo === undefined || !/^[0-9]{1,20}$/.test(tx.memo)) return null;
  const id = BigInt(tx.memo);
  return id < 2n ** 64n ? id : null;
}

export interface WatcherOptions {
  readonly db: Db;
  readonly horizon: Horizon.Server;
  readonly anchorAccount: string;
  readonly usdcIssuer: string;
  readonly cursorName?: string;
  readonly log?: (message: string) => void;
}

/**
 * Sets the watcher's starting point once: just after the anchor account's
 * latest payment, so the account's history is never replayed (replaying it
 * would refund old deposits a second time). The anchor calls this before its
 * HTTP side serves, so no payout can exist, let alone be funded, before the
 * cursor does. If payouts exist and the cursor is missing, a deposit could be
 * behind the latest payment, so it refuses rather than guess.
 */
export async function initDepositCursor(options: Pick<WatcherOptions, "db" | "horizon" | "anchorAccount" | "cursorName">): Promise<string> {
  const cursorName = options.cursorName ?? `deposits:${options.anchorAccount}`;
  const existing = await getCursor(options.db, cursorName);
  if (existing !== null) return existing;
  const { rows } = await options.db.query("select 1 from payouts limit 1");
  if (rows.length > 0) {
    throw new Error(`the deposit cursor ${cursorName} is missing but payouts exist; restore it (cursors table) rather than skip deposits`);
  }
  const latest = await options.horizon.payments().forAccount(options.anchorAccount).order("desc").limit(1).call();
  await options.db.query("insert into cursors (name, paging_token) values ($1, $2) on conflict (name) do nothing", [
    cursorName,
    latest.records[0]?.paging_token ?? "0",
  ]);
  return (await getCursor(options.db, cursorName)) ?? "0";
}

/** How many times one payment may fail to be recorded before it is quarantined. */
export const QUARANTINE_AFTER_ATTEMPTS = 3;

/**
 * Counts a failure to record one payment (or one Horizon record that could not
 * be read). Returns true once it is quarantined: the cursor may then move past
 * it. A failure that might be passing (the database blinked) is only counted;
 * the record is tried again on the next tick, in order.
 */
export async function recordDepositFailure(
  db: Db,
  failure: { operationId: string; txHash: string; pagingToken: string; from?: string; amountUsdc?: string; payment: unknown; error: unknown },
  attemptsBeforeQuarantine = QUARANTINE_AFTER_ATTEMPTS,
): Promise<boolean> {
  const message = failure.error instanceof Error ? `${failure.error.name}: ${failure.error.message}` : String(failure.error);
  const { rows } = await db.query<{ quarantined: boolean }>(
    `insert into deposit_failures (operation_id, tx_hash, paging_token, from_account, amount_usdc, payment, last_error, quarantined_at)
     values ($1, $2, $3, $4, $5, $6, $7, case when $8::int <= 1 then now() end)
     on conflict (operation_id) do update set attempts = deposit_failures.attempts + 1, last_error = excluded.last_error,
       quarantined_at = coalesce(deposit_failures.quarantined_at, case when deposit_failures.attempts + 1 >= $8::int then now() end),
       updated_at = now()
     returning quarantined_at is not null as quarantined`,
    [
      failure.operationId,
      failure.txHash,
      failure.pagingToken,
      failure.from ?? null,
      failure.amountUsdc ?? null,
      JSON.stringify(failure.payment, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      message.slice(0, 2000),
      attemptsBeforeQuarantine,
    ],
  );
  return rows[0]?.quarantined === true;
}

async function isQuarantined(db: Db, operationId: string): Promise<boolean> {
  const { rows } = await db.query("select 1 from deposit_failures where operation_id = $1 and quarantined_at is not null", [operationId]);
  return rows.length > 0;
}

/**
 * Polls Horizon for payments to the anchor from the saved cursor. Polling,
 * not streaming: a restart or a dropped connection simply resumes from the
 * last committed cursor. Returns how many records were read.
 *
 * A payment that keeps failing to record (a bad record, a bug) is quarantined
 * after a few tries so the cursor moves on; it is kept in deposit_failures for
 * a person, and /health counts it. Until then the tick stops at it, so
 * payments are always recorded in order.
 */
export async function pollDeposits(options: WatcherOptions): Promise<number> {
  const cursorName = options.cursorName ?? `deposits:${options.anchorAccount}`;
  let cursor = await initDepositCursor(options);
  const page = await options.horizon.payments().forAccount(options.anchorAccount).join("transactions").cursor(cursor).order("asc").limit(200).call();
  for (const record of page.records) {
    let payments: IncomingPayment[];
    try {
      payments = toIncoming(record, options.anchorAccount, options.usdcIssuer, cursor);
    } catch (error) {
      const failure = { operationId: record.id, txHash: record.transaction_hash, pagingToken: record.paging_token, payment: { id: record.id, type: record.type }, error };
      if (!(await recordDepositFailure(options.db, failure))) throw error;
      options.log?.(`QUARANTINED Horizon record ${record.id} (${record.transaction_hash}): it could not be read: ${String(error)}`);
      payments = [];
    }
    if (payments.length === 0) await setCursor(options.db, cursorName, record.paging_token);
    for (const incoming of payments) {
      if (await isQuarantined(options.db, incoming.operationId)) {
        await setCursor(options.db, cursorName, incoming.pagingToken);
        continue;
      }
      let decision: Decision | null;
      try {
        decision = await applyPayment(options.db, cursorName, incoming);
      } catch (error) {
        const quarantined = await recordDepositFailure(options.db, {
          operationId: incoming.operationId,
          txHash: incoming.txHash,
          pagingToken: incoming.pagingToken,
          from: incoming.from,
          amountUsdc: incoming.amountUsdc.toString(),
          payment: incoming,
          error,
        });
        if (!quarantined) throw error;
        options.log?.(
          `QUARANTINED deposit ${incoming.operationId} (${incoming.txHash}, ${incoming.amountUsdc} units from ${incoming.from}): ${error instanceof Error ? error.message : String(error)}; a person must decide what to do with it`,
        );
        await setCursor(options.db, cursorName, incoming.pagingToken);
        continue;
      }
      if (decision) options.log?.(`deposit ${incoming.txHash.slice(0, 12)} to mux ${incoming.muxId ?? "none"}: ${decision.kind}${decision.kind === "refund" ? ` (${decision.reason})` : ""}`);
    }
    cursor = record.paging_token;
  }
  return page.records.length;
}
