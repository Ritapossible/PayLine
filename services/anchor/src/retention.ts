/**
 * Deletes what the anchor no longer needs, so names, account numbers and
 * prices of things that never became a payout are not kept forever
 * (ANCHOR_RETENTION_DAYS, default 30; 0 keeps them):
 * - firm quotes that expired unused (no payout, payroll leg or SEP-38 quote uses them);
 * - SEP-38 quotes that expired unused;
 * - SEP transactions that never got a payout or a payment (an unfinished
 *   SEP-24 form, an open SEP-6 withdrawal nobody paid).
 * Anything a payout, a deposit or a receipt points to is kept: that is the
 * record of money that moved. Used SEP-10 challenges and old per-day
 * name-check counters go too. SEP-12 customers stay until their owner
 * deletes them (DELETE /kyc/customer).
 */
import type { Db } from "./db/index.js";

const BATCH = 1000;
const EVERY_MS = 60 * 60_000;

export interface PurgeCounts {
  readonly quotes: number;
  readonly sep38Quotes: number;
  readonly sepTransactions: number;
  readonly challenges: number;
  readonly nameChecks: number;
}

export async function purgeExpired(db: Db, retentionDays: number, now: Date = new Date()): Promise<PurgeCounts> {
  const del = async (sql: string, values: unknown[]) => (await db.query(sql, values)).rowCount ?? 0;
  const challenges = await del(`delete from sep10_challenges where tx_hash in (select tx_hash from sep10_challenges where expires_at < $1::timestamptz - interval '1 day' limit ${BATCH})`, [now]);
  const nameChecks = await del("delete from name_check_counts where day < ($1::timestamptz - interval '7 days')::date", [now]);
  if (retentionDays <= 0) return { quotes: 0, sep38Quotes: 0, sepTransactions: 0, challenges, nameChecks };
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  const sepTransactions = await del(
    `delete from sep_transactions where id in (
       select t.id from sep_transactions t
        where t.payout_id is null and t.created_at < $1
          and not exists (select 1 from deposits d where d.sep_transaction_id = t.id)
        limit ${BATCH})`,
    [cutoff],
  );
  const sep38Quotes = await del(
    `delete from sep38_quotes where id in (
       select q.id from sep38_quotes q
        where q.bound_quote_id is null and q.expires_at < $1
          and not exists (select 1 from sep_transactions t where t.sep38_quote_id = q.id)
        limit ${BATCH})`,
    [cutoff],
  );
  const quotes = await del(
    `delete from quotes where id in (
       select q.id from quotes q
        where q.expires_at < $1
          and not exists (select 1 from payouts p where p.quote_id = q.id)
          and not exists (select 1 from payroll_legs l where l.quote_id = q.id)
          and not exists (select 1 from sep38_quotes s where s.bound_quote_id = q.id)
        limit ${BATCH})`,
    [cutoff],
  );
  return { quotes, sep38Quotes, sepTransactions, challenges, nameChecks };
}

/** Runs purgeExpired at most once an hour, as a worker stage. */
export class Retention {
  #lastRunAt = 0;

  constructor(
    private readonly db: Db,
    private readonly retentionDays: number,
    private readonly log?: (message: string) => void,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async tick(): Promise<void> {
    const now = this.now();
    if (now.getTime() - this.#lastRunAt < EVERY_MS) return;
    const counts = await purgeExpired(this.db, this.retentionDays, now);
    this.#lastRunAt = now.getTime();
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (total) this.log?.(`retention: deleted ${JSON.stringify(counts)}`);
  }
}
