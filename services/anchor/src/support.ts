/**
 * The way out of needs_support and refund_failed, for an operator, once the
 * cause is fixed (RPC back, the fee account topped up, a trustline added,
 * the contract redeployed). Nothing here moves money by itself: it puts the
 * payout, leg or deposit back in the queue, and the worker does the rest
 * with the usual checks.
 *
 * A transaction that landed and failed on chain blocks its step for good
 * (chain_ops status 'failed'). Such a transaction can never land again, so
 * retiring it (status 'dropped') lets the step build a new one without any
 * risk of paying twice.
 */
import type { Queryable } from "./db/index.js";
import { transitionLeg, type PayrollLegRow, type PayrollLegStatus } from "./payroll.js";
import { getPayout, transition, type PayoutRow, type PayoutStatus } from "./store.js";

export class SupportError extends Error {
  override readonly name = "SupportError";
}

async function retireFailedOps(db: Queryable, subject: string): Promise<number> {
  const { rowCount } = await db.query(
    `update chain_ops set status = 'dropped', error = 'retired by an operator after: ' || coalesce(error, 'failed on-chain'), updated_at = now()
     where subject = $1 and status = 'failed'`,
    [subject],
  );
  return rowCount ?? 0;
}

/**
 * Sends a payout in needs_support back to the step it stopped in, or with
 * `refund` on to refunding. Refunding a payout that stopped while paying the
 * bank is only safe once the bank shows no transfer was made: check first.
 */
export async function retryPayout(db: Queryable, id: string, options: { refund?: boolean } = {}): Promise<{ payout: PayoutRow; retiredOps: number }> {
  const payout = await getPayout(db, id);
  if (!payout) throw new SupportError(`no payout ${id}`);
  if (payout.status !== "needs_support") throw new SupportError(`payout ${id} is ${payout.status}, not needs_support`);
  const to: PayoutStatus | null = options.refund ? "refunding" : payout.supportFrom;
  if (!to) throw new SupportError(`payout ${id} does not record the step it stopped in; pass --refund to refund it`);
  const retiredOps = await retireFailedOps(db, id);
  return { payout: await transition(db, id, "needs_support", to, { failure: null, supportFrom: null }), retiredOps };
}

/** As retryPayout, for a payroll leg. A refunded leg's USDC goes to the payee's own wallet. */
export async function retryLeg(db: Queryable, id: string, options: { refund?: boolean } = {}): Promise<{ leg: PayrollLegRow; retiredOps: number }> {
  const { rows } = await db.query<{ status: string; support_from: string | null }>("select status, support_from from payroll_legs where id = $1", [id]);
  const leg = rows[0];
  if (!leg) throw new SupportError(`no payroll leg ${id}`);
  if (leg.status !== "needs_support") throw new SupportError(`payroll leg ${id} is ${leg.status}, not needs_support`);
  const to = (options.refund ? "refunding" : leg.support_from) as PayrollLegStatus | null;
  if (!to) throw new SupportError(`payroll leg ${id} does not record the step it stopped in; pass --refund to refund it`);
  const retiredOps = await retireFailedOps(db, id);
  return { leg: await transitionLeg(db, id, "needs_support", to, { failure: null, supportFrom: null }), retiredOps };
}

/** Puts a stray deposit whose refund failed back in the refund queue. */
export async function retryStrayRefund(db: Queryable, operationId: string): Promise<{ retiredOps: number }> {
  const { rowCount } = await db.query(
    `update deposits set disposition = 'refund_due', refund_attempts = 0, last_refund_attempt_at = null
     where operation_id = $1 and disposition = 'refund_failed'`,
    [operationId],
  );
  if (rowCount !== 1) throw new SupportError(`deposit ${operationId} is not refund_failed`);
  return { retiredOps: await retireFailedOps(db, `deposit:${operationId}`) };
}

/** Everything that waits for a person, oldest first. */
export async function needsAttention(db: Queryable): Promise<Record<string, unknown[]>> {
  const q = async (sql: string) => (await db.query(sql)).rows;
  return {
    payouts: await q("select id, support_from, failure, updated_at from payouts where status = 'needs_support' order by updated_at limit 100"),
    payroll_legs: await q("select id, support_from, failure, updated_at from payroll_legs where status = 'needs_support' order by updated_at limit 100"),
    refund_failed: await q("select operation_id, from_account, amount_usdc::text, refund_attempts, refund_error from deposits where disposition = 'refund_failed' order by created_at limit 100"),
    quarantined: await q(
      "select operation_id, tx_hash, from_account, amount_usdc, attempts, last_error from deposit_failures where quarantined_at is not null and resolved_at is null order by created_at limit 100",
    ),
    retrying: await q(
      `select id, status, attempts, last_error, next_attempt_at from payouts where attempts > 0 and status not in ('paid', 'refunded', 'expired', 'needs_support')
       union all
       select id, status, attempts, last_error, next_attempt_at from payroll_legs where attempts > 0 and status not in ('paid', 'refunded', 'abandoned', 'needs_support')
       order by attempts desc limit 100`,
    ),
  };
}
