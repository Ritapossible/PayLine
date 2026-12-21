/**
 * Abuse limits for the anchor's HTTP side. SEP-10 tokens are free for any
 * keypair, and several routes ask the bank for the name on an account
 * number, so without limits the anchor is an open "account number to name"
 * lookup that also burns the bank provider's quota.
 *
 * - Per IP, per minute: every route (general), and a lower one for routes
 *   that call the bank. IPv6 callers count per /64.
 * - Per SEP-10 account, per minute, on routes that call the bank. Payline's
 *   API clients (ANCHOR_API_CLIENTS) call from one address for everyone they
 *   serve, so they skip the per-IP limits and get a higher per-account one.
 * - Per SEP-10 account, per UTC day, bank name checks: kept in Postgres so a
 *   restart or another copy does not reset it. API clients are not capped
 *   here; the API limits its own callers.
 *
 * The per-minute counters are in memory, per copy: enough for abuse
 * protection, which is all they are for. Money limits are never here.
 */
import type { Queryable } from "../db/index.js";

export const ANCHOR_LIMITS = {
  /** Any route, per IP. */
  general_ip: 300,
  /** Routes that ask the bank for an account name, per IP. */
  bank_ip: 20,
  /** The same routes, per SEP-10 account. */
  bank_account: 10,
  /**
   * The same routes, per API client account (ANCHOR_API_CLIENT_PER_MINUTE).
   * The API serves every employer and agent through one account and caps
   * keyless quotes itself, below this.
   */
  bank_api_client: 3000,
} as const;

export type LimitGroup = keyof typeof ANCHOR_LIMITS;

/** Bank name checks a SEP-10 account (not an API client) may cause per UTC day. */
export const DAILY_NAME_CHECKS = 50;

export class RateLimited extends Error {
  override readonly name = "RateLimited";
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
  }
}

/** Fixed-window counter per group and caller. */
export class RateLimiter {
  readonly #limits: Record<LimitGroup, number>;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #counts = new Map<string, { windowStart: number; count: number }>();

  constructor(options: { limits?: Partial<Record<LimitGroup, number>>; windowMs?: number; now?: () => number } = {}) {
    this.#limits = { ...ANCHOR_LIMITS, ...options.limits };
    this.#windowMs = options.windowMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  /** Counts one request; throws RateLimited once the caller is over the group's limit in this window. */
  hit(group: LimitGroup, caller: string): void {
    const now = this.#now();
    const windowStart = now - (now % this.#windowMs);
    const key = `${group}:${caller}`;
    const entry = this.#counts.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      if (this.#counts.size >= 50_000) this.#prune(windowStart);
      this.#counts.set(key, { windowStart, count: 1 });
      return;
    }
    entry.count++;
    if (entry.count > this.#limits[group]) {
      const seconds = Math.max(1, Math.ceil((windowStart + this.#windowMs - now) / 1000));
      throw new RateLimited(`too many requests; try again in ${seconds} seconds`, seconds);
    }
  }

  #prune(current: number): void {
    for (const [key, entry] of this.#counts) if (entry.windowStart !== current) this.#counts.delete(key);
  }
}

/**
 * The caller key for an address: IPv4 as is, IPv6 by its /64 (one host
 * usually holds a whole /64, so per-address counting would be no limit).
 */
export function ipKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(8 - left.length - right.length, 0)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Counts one bank name check for `account` today; throws RateLimited past `cap`. */
export async function spendNameCheck(db: Queryable, account: string, cap = DAILY_NAME_CHECKS, now: Date = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  const { rows } = await db.query<{ count: number }>(
    `insert into name_check_counts (account, day, count) values ($1, $2, 1)
     on conflict (account, day) do update set count = name_check_counts.count + 1
     returning count`,
    [account, day],
  );
  if ((rows[0]?.count ?? 0) > cap) {
    const tomorrow = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
    throw new RateLimited(`this account has used today's ${cap} bank account checks; try again tomorrow (UTC)`, Math.ceil((tomorrow - now.getTime()) / 1000));
  }
}
