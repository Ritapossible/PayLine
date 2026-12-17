import { ApiError } from "./errors.js";

/**
 * Requests per minute per caller: the IP for the routes that need no key, the
 * organization for the routes that do (each of these calls the bank or the anchor).
 */
export const PUBLIC_LIMITS = {
  /** Account-name lookups: low, so an open lookup cannot be used to enumerate bank accounts. */
  resolve: 10,
  /** Indicative prices. */
  price: 30,
  /** POST /v1/x402/payouts: each call without a payment asks the anchor for a firm quote. */
  x402: 30,
  /** Reading x402 payouts and receipts by id. */
  read: 120,
  /** POST /v1/quotes, per organization: each is a firm quote with a bank name check. */
  quote: 60,
  /** POST /v1/bank-accounts/resolve and POST /v1/bank-accounts, per organization: bank name checks. */
  lookup: 30,
  /** POST /v1/payroll-runs, per organization: each preview asks for a firm quote per naira leg. */
  payroll_preview: 10,
  /** GET /v1/receipts/{id}/private-proof, per organization: each makes a zero-knowledge proof, which takes a few seconds of CPU. */
  private_proof: 10,
  /** POST /v1/passkey-wallet and its challenge, per person: each wallet is a contract the relayer pays to deploy. */
  passkey_wallet: 10,
} as const;

export type LimitGroup = keyof typeof PUBLIC_LIMITS;

/**
 * Fixed-window request counter, in memory, per caller and route group. It
 * keeps the routes that call the bank or the anchor from being used to
 * enumerate bank accounts or flood the anchor with quotes, with or without a key. Each API copy counts on its own, so the limit
 * is per copy; that is enough for abuse protection, which is all it is for.
 * Money limits are not here: they live in the database (see x402.ts).
 */
export class RateLimiter {
  readonly #limits: Record<LimitGroup, number>;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #counts = new Map<string, { windowStart: number; count: number }>();

  constructor(options: { limits?: Partial<Record<LimitGroup, number>>; windowMs?: number; now?: () => number } = {}) {
    this.#limits = { ...PUBLIC_LIMITS, ...options.limits };
    this.#windowMs = options.windowMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  /** Counts one request; throws `rate_limited` once the caller is over the group's limit in the current window. */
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
      const seconds = Math.ceil((windowStart + this.#windowMs - now) / 1000);
      throw new ApiError("rate_limited", `too many requests; try again in ${seconds} seconds`);
    }
  }

  #prune(current: number): void {
    for (const [key, entry] of this.#counts) if (entry.windowStart !== current) this.#counts.delete(key);
  }
}
