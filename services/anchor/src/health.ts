import type { Queryable } from "./db/index.js";
import type { WorkerHealth } from "./worker.js";

export interface HealthReport {
  readonly status: 200 | 503;
  readonly body: Record<string, unknown>;
}

export interface HealthOptions {
  readonly db: Queryable;
  readonly worker: WorkerHealth;
  /** The leader is unhealthy once no stage has finished without an error for this long. */
  readonly staleAfterMs: number;
  readonly cursorName: string;
}

/**
 * What /health reports. A standby (or the HTTP side before the worker starts)
 * is healthy if the database answers. The leader is also unhealthy (503) when
 * no worker stage has finished without an error within `staleAfterMs`. That
 * is for monitoring: a host such as Railway does not restart a running
 * service for a failing health check, so the worker's own watchdog
 * (startWatchdog) exits instead. The counts are things a person should look at.
 */
export async function healthReport(o: HealthOptions): Promise<HealthReport> {
  let counts: Record<string, unknown>;
  try {
    const { rows } = await o.db.query<Record<string, unknown>>(
      `select
         (select count(*) from payouts where status = 'needs_support')::int as payouts_needs_support,
         (select count(*) from payroll_legs where status = 'needs_support')::int as payroll_legs_needs_support,
         (select count(*) from payouts where status in ('funded', 'settled', 'paying_bank', 'refunding') and attempts > 0)::int as payouts_retrying,
         (select count(*) from payroll_legs where status in ('awaiting_receipt', 'settled', 'paying_bank', 'refunding') and attempts > 0)::int as payroll_legs_retrying,
         (select count(*) from deposits where disposition = 'refund_due')::int as deposits_refund_due,
         (select count(*) from deposits where disposition = 'refund_failed')::int as deposits_refund_failed,
         (select count(*) from deposit_failures where quarantined_at is not null and resolved_at is null)::int as deposits_quarantined,
         (select updated_at from cursors where name = $1) as deposit_cursor_updated_at`,
      [o.cursorName],
    );
    counts = rows[0] ?? {};
  } catch (error) {
    return { status: 503, body: { ok: false, error: `database: ${error instanceof Error ? error.message : String(error)}` } };
  }
  const w = o.worker;
  const now = w.now();
  const cursorAt = counts["deposit_cursor_updated_at"];
  const cursorAgeSeconds = cursorAt instanceof Date ? Math.round((now.getTime() - cursorAt.getTime()) / 1000) : null;
  const attention = Object.fromEntries(Object.entries(counts).filter(([key]) => key !== "deposit_cursor_updated_at"));
  const worker: Record<string, unknown> = { role: w.role };
  if (w.role !== "leader") return { status: 200, body: { ok: true, worker, attention } };

  const progress = w.lastProgressAt ?? w.leaderSince;
  const ageMs = progress ? now.getTime() - progress.getTime() : Number.POSITIVE_INFINITY;
  const stale = ageMs > o.staleAfterMs;
  Object.assign(worker, {
    leader_since: w.leaderSince?.toISOString() ?? null,
    last_tick_at: w.lastTickAt?.toISOString() ?? null,
    last_progress_at: w.lastProgressAt?.toISOString() ?? null,
    stale,
    deposit_cursor_age_seconds: cursorAgeSeconds,
    stages: Object.fromEntries(
      Object.entries(w.stages()).map(([name, s]) => [
        name,
        { last_ok_at: s.lastOkAt?.toISOString() ?? null, last_error_at: s.lastErrorAt?.toISOString() ?? null, last_error: s.lastError === null ? null : "failed", consecutive_errors: s.consecutiveErrors, last_ms: s.lastMs },
      ]),
    ),
  });
  return { status: stale ? 503 : 200, body: { ok: !stale, worker, attention } };
}
