import { isIP } from "node:net";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";

/**
 * Requests per minute per caller: the IP for the routes that need no key, the
 * organization for the routes that do (each of these calls the bank or the
 * anchor), and both for the routes that reveal an account holder's name, since
 * a new organization costs nothing (any new Stellar key signs in to one).
 */
export const PUBLIC_LIMITS = {
  /** Account-name lookups: low, so an open lookup cannot be used to enumerate bank accounts. */
  resolve: 10,
  /** Indicative prices. */
  price: 30,
  /** POST /v1/x402/payouts: each call without a payment asks the anchor for a firm quote. */
  x402: 30,
  /**
   * The same calls without a payment, across every caller (one bucket):
   * API_KEYLESS_QUOTES_PER_MINUTE. Many IPs together must not use up the
   * anchor's limit for the API, which signed-in payouts and payroll share.
   */
  x402_all: 300, // a tenth of the anchor's default per-API-client limit (3,000)
  /** Reading x402 payouts and receipts, and public receipts, by id. */
  read: 120,
  /** POST /v1/quotes, per organization: each is a firm quote with a bank name check. */
  quote: 60,
  /** POST /v1/bank-accounts/resolve and POST /v1/bank-accounts, per organization: bank name checks. */
  lookup: 30,
  /**
   * Per caller IP, across every signed-in route that reveals an account
   * holder's name (name checks, bank-account registration, quotes), on top of
   * the per-organization limits: one IP cannot reset its count with new sign-ins.
   */
  name_ip: 60,
  /** Sign-in: SEP-10 challenges and tokens, and linking a second sign-in method, per caller IP. */
  auth: 30,
  /** POST /v1/payroll-runs, per organization: each preview asks for a firm quote per naira leg. */
  payroll_preview: 10,
  /** GET /v1/payees, per organization: each read walks the payees in the contract. */
  payees: 30,
  /** GET /v1/receipts/{id}/private-proof, per organization: each makes a zero-knowledge proof, which takes a few seconds of CPU. */
  private_proof: 10,
  /** POST /v1/passkey-wallet and its challenge, per person: each wallet is a contract the relayer pays to deploy. */
  passkey_wallet: 10,
  /**
   * Transactions prepared for a payee owner or a passkey wallet to sign
   * (accept, destination, wallet limit), per person: each simulates on Soroban
   * RPC, for a passkey wallet with the relayer as source.
   */
  prepare: 20,
  /** Passkey-signed calls the relayer sends and pays for, per person. A daily fee budget applies as well. */
  passkey_submit: 10,
  /** GET /v1/me/balances, per person: each reads two token balances per wallet from Soroban RPC. */
  read_balances: 30,
  /** POST /v1/demo/payroll, per caller IP. Runs are also spaced out and capped per day across every caller. */
  demo_payroll: 3,
  /** POST /v1/me/faucet, per person and per caller IP. Each person also gets one claim per day (faucet.ts). */
  faucet: 5,
  /** POST /v1/email-invites, per person. */
  invites: 60,
} as const;

export type LimitGroup = keyof typeof PUBLIC_LIMITS;

/** Where the counts live: Postgres when the API runs (so every copy shares them), memory in tests. */
export interface RateStore {
  /** Adds one to `key`'s count in the window that starts at `windowStart` (ms) and returns the new count. */
  increment(key: string, windowStart: number, windowMs: number): Promise<number>;
}

/** Counts in this process only. */
export class MemoryRateStore implements RateStore {
  readonly #counts = new Map<string, { windowStart: number; count: number }>();

  increment(key: string, windowStart: number): Promise<number> {
    const entry = this.#counts.get(key);
    if (!entry || entry.windowStart !== windowStart) {
      if (this.#counts.size >= 50_000) for (const [k, e] of this.#counts) if (e.windowStart !== windowStart) this.#counts.delete(k);
      this.#counts.set(key, { windowStart, count: 1 });
      return Promise.resolve(1);
    }
    entry.count++;
    return Promise.resolve(entry.count);
  }
}

/**
 * Fixed-window counters in the `rate_limits` table, one upsert per request, so
 * the limits hold across every copy of the API. Old windows are pruned now and
 * then. If the database cannot be reached, counting falls back to this
 * process's memory rather than failing the request.
 */
export class PgRateStore implements RateStore {
  readonly #db: Db;
  readonly #fallback = new MemoryRateStore();
  readonly #log: (message: string) => void;
  #lastPrune = 0;
  #lastWarn = 0;

  constructor(db: Db, log: (message: string) => void = (m) => console.warn(`${new Date().toISOString()} ${m}`)) {
    this.#db = db;
    this.#log = log;
  }

  async increment(key: string, windowStart: number, windowMs: number): Promise<number> {
    try {
      const { rows } = await this.#db.query<{ count: number }>(
        `insert into rate_limits (key, window_start, count) values ($1, $2, 1)
         on conflict (key, window_start) do update set count = rate_limits.count + 1
         returning count`,
        [key, new Date(windowStart)],
      );
      const now = Date.now();
      if (now - this.#lastPrune > windowMs) {
        this.#lastPrune = now;
        void this.#db.query("delete from rate_limits where window_start < $1", [new Date(windowStart - windowMs)]).catch(() => undefined);
      }
      return rows[0]?.count ?? 1;
    } catch (error) {
      const now = Date.now();
      if (now - this.#lastWarn > 60_000) {
        this.#lastWarn = now;
        this.#log(`rate limits: counting in memory, the database did not answer (${error instanceof Error ? error.message : String(error)})`);
      }
      return this.#fallback.increment(key, windowStart);
    }
  }
}

/**
 * The bucket for a caller's IP: IPv4 as is, IPv6 by its /64, since one
 * subscriber usually holds a whole /64 and could otherwise use a fresh address
 * for every request.
 */
export function ipBucket(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail] = ip.toLowerCase().replace(/%.*$/, "").split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => "0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g || "0", 16).toString(16))
    .join(":")}::/64`;
}

/**
 * Fixed-window request counter per caller and route group. It keeps the
 * routes that call the bank or the anchor from being used to enumerate bank
 * accounts or flood the anchor with quotes, with or without a key. Money
 * limits are not here: they live in the database (see x402.ts and keys.ts).
 */
export class RateLimiter {
  readonly #limits: Record<LimitGroup, number>;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #store: RateStore;

  constructor(options: { limits?: Partial<Record<LimitGroup, number>>; windowMs?: number; now?: () => number; store?: RateStore } = {}) {
    this.#limits = { ...PUBLIC_LIMITS, ...options.limits };
    this.#windowMs = options.windowMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#store = options.store ?? new MemoryRateStore();
  }

  /** Counts one request; throws `rate_limited` once the caller is over the group's limit in the current window. */
  async hit(group: LimitGroup, caller: string): Promise<void> {
    const now = this.#now();
    const windowStart = now - (now % this.#windowMs);
    const count = await this.#store.increment(`${group}:${caller}`, windowStart, this.#windowMs);
    if (count > this.#limits[group]) {
      const seconds = Math.ceil((windowStart + this.#windowMs - now) / 1000);
      throw new ApiError("rate_limited", `too many requests; try again in ${seconds} seconds`, seconds);
    }
  }

  /** Counts one request per caller IP (IPv6 by its /64). */
  hitIp(group: LimitGroup, ip: string): Promise<void> {
    return this.hit(group, `ip:${ipBucket(ip)}`);
  }
}
