/**
 * A small fixed-window limiter for the live demo's "send" route. Each call
 * spends test USDC from the demo wallet, so a visitor gets a few tries and the
 * whole site a few dozen an hour. It lives in memory, so on a host that runs
 * several instances each one counts separately: treat it as a backstop and put
 * a rate rule on the route at the edge as well (see DEPLOY.md, "Live demo").
 */
export interface WindowRule {
  readonly limit: number;
  readonly windowMs: number;
}

export interface LimitResult {
  readonly ok: boolean;
  /** Seconds until the window that refused this call opens again. */
  readonly retryAfter: number;
}

export class FixedWindowLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly rule: WindowRule,
    private readonly maxKeys = 10_000,
  ) {}

  /** Counts one call for `key` and says whether it is allowed; `limit` overrides the rule's limit. */
  take(key: string, now = Date.now(), limit = this.rule.limit): LimitResult {
    const entry = this.hits.get(key);
    if (!entry || now - entry.start >= this.rule.windowMs) {
      if (this.hits.size >= this.maxKeys) this.sweep(now);
      this.hits.set(key, { start: now, count: 1 });
      return { ok: true, retryAfter: 0 };
    }
    if (entry.count >= limit) {
      return { ok: false, retryAfter: Math.ceil((entry.start + this.rule.windowMs - now) / 1000) };
    }
    entry.count += 1;
    return { ok: true, retryAfter: 0 };
  }

  /** Gives back a call that never reached the payer (for example, refused by a later check). */
  refund(key: string): void {
    const entry = this.hits.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }

  private sweep(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.start >= this.rule.windowMs) this.hits.delete(key);
    }
    // Still full of live windows: drop the oldest so memory stays bounded.
    while (this.hits.size >= this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }
}

/** Three live payouts per visitor every ten minutes. */
export const perVisitor = new FixedWindowLimiter({ limit: 3, windowMs: 10 * 60_000 });
/** Thirty live payouts an hour for the whole instance. */
export const perInstance = new FixedWindowLimiter({ limit: 30, windowMs: 60 * 60_000 });
/**
 * A daily count for this instance (LIVE_DEMO_DAILY_CAP). These counters shape traffic only: the
 * limit on money is the API's per-wallet daily cap, kept in Postgres for every instance (x402.ts).
 */
export const perDay = new FixedWindowLimiter({ limit: 50, windowMs: 24 * 60 * 60_000 });

/** One payout at a time from the demo wallet, so two visitors never race for the same USDC. */
let chain: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.catch(() => undefined);
  return run;
}
