import { createHash, randomBytes } from "node:crypto";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, newId } from "@payline/shared";
import { big, withTransaction, type Db, type Queryable } from "./db.js";
import { ApiError } from "./errors.js";
import type { Session } from "./accounts.js";

/** Testnet keys only. A live prefix would need mainnet, which Payline never touches. */
export const KEY_PREFIX = "pl_test_";
const KEY_SHAPE = /^pl_test_[A-Za-z0-9_-]{32}$/;
const MAX_ACTIVE_KEYS = 20;

/** A key's own daily limits, per rolling 24 hours over the payouts created with it; null is no limit. */
export interface KeyLimits {
  readonly dailyKobo: bigint | null;
  readonly dailyUsdc: bigint | null;
}

export interface ApiKey {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly limits: KeyLimits;
}

/** The caller behind a valid API key. */
export interface KeyPrincipal {
  readonly keyId: string;
  readonly organizationId: string;
}

interface KeyRow {
  id: string;
  name: string;
  hint: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  daily_limit_kobo: string | null;
  daily_limit_usdc: string | null;
}

const KEY_COLUMNS = "id, name, hint, created_at, last_used_at, revoked_at, daily_limit_kobo, daily_limit_usdc";

const toKey = (r: KeyRow): ApiKey => ({
  id: r.id,
  name: r.name,
  hint: r.hint,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
  limits: { dailyKobo: r.daily_limit_kobo === null ? null : big(r.daily_limit_kobo), dailyUsdc: r.daily_limit_usdc === null ? null : big(r.daily_limit_usdc) },
});

const hash = (secret: string): Buffer => createHash("sha256").update(secret).digest();

export const looksLikeKey = (token: string): boolean => token.startsWith(KEY_PREFIX);

/** Creates a key for the session's organization. The secret is returned here and never again. */
export function createKey(db: Db, session: Session, name: string, limits: KeyLimits = { dailyKobo: null, dailyUsdc: null }): Promise<{ key: ApiKey; secret: string }> {
  return withTransaction(db, async (client) => {
    // One key creation at a time per organization, so the cap holds under concurrency.
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`keys:${session.organizationId}`]);
    const active = await client.query<{ n: string }>("select count(*) as n from api_keys where organization_id = $1 and revoked_at is null", [
      session.organizationId,
    ]);
    if (Number(active.rows[0]?.n ?? 0) >= MAX_ACTIVE_KEYS) throw new ApiError("too_many_keys", `an organization can have at most ${MAX_ACTIVE_KEYS} active keys; revoke one first`);
    const secret = KEY_PREFIX + randomBytes(24).toString("base64url");
    const { rows } = await client.query<KeyRow>(
      `insert into api_keys (id, organization_id, name, secret_hash, hint, created_by, daily_limit_kobo, daily_limit_usdc) values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning ${KEY_COLUMNS}`,
      [newId("key"), session.organizationId, name, hash(secret), secret.slice(0, KEY_PREFIX.length + 4), session.userId, limits.dailyKobo, limits.dailyUsdc],
    );
    const row = rows[0];
    if (!row) throw new Error("insert returned no row");
    return { key: toKey(row), secret };
  });
}

export async function listKeys(db: Db, session: Session): Promise<ApiKey[]> {
  const { rows } = await db.query<KeyRow>(`select ${KEY_COLUMNS} from api_keys where organization_id = $1 order by created_at desc, id desc`, [session.organizationId]);
  return rows.map(toKey);
}

/** Revokes a key at once. Revoking twice is harmless; another organization's key reads as not found. */
export async function revokeKey(db: Db, session: Session, id: string): Promise<ApiKey> {
  const { rows } = await db.query<KeyRow>(
    `update api_keys set revoked_at = coalesce(revoked_at, now()) where id = $1 and organization_id = $2
     returning ${KEY_COLUMNS}`,
    [id, session.organizationId],
  );
  const row = rows[0];
  if (!row) throw new ApiError("not_found", "no such API key");
  return toKey(row);
}

/** Returns who a key belongs to, or throws invalid_key. Notes when it was last used (at most once a minute). */
export async function authenticateKey(db: Db, secret: string): Promise<KeyPrincipal> {
  if (!KEY_SHAPE.test(secret)) throw new ApiError("invalid_key", "invalid API key");
  const { rows } = await db.query<{ id: string; organization_id: string; last_used_at: Date | null }>(
    "select id, organization_id, last_used_at from api_keys where secret_hash = $1 and revoked_at is null",
    [hash(secret)],
  );
  const row = rows[0];
  if (!row) throw new ApiError("invalid_key", "invalid or revoked API key");
  if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > 60_000) {
    await db.query("update api_keys set last_used_at = now() where id = $1", [row.id]);
  }
  return { keyId: row.id, organizationId: row.organization_id };
}

/**
 * Sets or clears a key's daily limits; only the fields given change. Applies
 * to payouts created from now on, counting those of the last 24 hours.
 */
export async function updateKeyLimits(db: Db, session: Session, id: string, limits: Partial<KeyLimits>): Promise<ApiKey> {
  const { rows } = await db.query<KeyRow>(
    `update api_keys set
       daily_limit_kobo = case when $3 then $4::bigint else daily_limit_kobo end,
       daily_limit_usdc = case when $5 then $6::bigint else daily_limit_usdc end
     where id = $1 and organization_id = $2
     returning ${KEY_COLUMNS}`,
    [id, session.organizationId, limits.dailyKobo !== undefined, limits.dailyKobo ?? null, limits.dailyUsdc !== undefined, limits.dailyUsdc ?? null],
  );
  const row = rows[0];
  if (!row) throw new ApiError("not_found", "no such API key");
  return toKey(row);
}

/** A key's limits, or null when it has none. */
export async function keyLimits(q: Queryable, keyId: string): Promise<KeyLimits | null> {
  const { rows } = await q.query<{ daily_limit_kobo: string | null; daily_limit_usdc: string | null }>(
    "select daily_limit_kobo, daily_limit_usdc from api_keys where id = $1",
    [keyId],
  );
  const row = rows[0];
  if (!row || (row.daily_limit_kobo === null && row.daily_limit_usdc === null)) return null;
  return { dailyKobo: row.daily_limit_kobo === null ? null : big(row.daily_limit_kobo), dailyUsdc: row.daily_limit_usdc === null ? null : big(row.daily_limit_usdc) };
}

/** How long a hold on a key's limits lasts if its request never finishes (the anchor call gives up after 15 s). */
export const KEY_HOLD_MS = 2 * 60_000;

/**
 * Refuses a payout that would take a key past its daily limits, counting the
 * key's payouts of the last 24 hours and the holds of payouts still being
 * created (all but `reference`'s own, a repeat of the same request). The
 * caller holds the key's lock (keyLimitLock) in the same transaction as the
 * hold it then takes, so two payouts cannot both pass. Expired payouts moved
 * no money and do not count.
 */
export async function checkKeyLimits(
  q: Queryable,
  keyId: string,
  limits: KeyLimits,
  add: { kobo: bigint; usdc: bigint; reference: string },
  now: Date,
): Promise<void> {
  const { rows } = await q.query<{ kobo: string; usdc: string }>(
    `select (coalesce(sum(kobo), 0))::text as kobo, (coalesce(sum(usdc), 0))::text as usdc from (
       select amount_kobo as kobo, total_usdc as usdc from payouts where created_by_key = $1 and created_at > $2 and status <> 'expired'
       union all
       select amount_kobo, total_usdc from key_limit_holds where key_id = $1 and expires_at > $3 and reference <> $4
     ) counted`,
    [keyId, new Date(now.getTime() - 24 * 60 * 60_000), now, add.reference],
  );
  const used = rows[0];
  if (limits.dailyKobo !== null && BigInt(used?.kobo ?? "0") + add.kobo > limits.dailyKobo) {
    throw new ApiError("over_key_limit", `this API key's daily limit is ₦${formatUnits(limits.dailyKobo, NGN_DECIMALS, NGN_DECIMALS)} per 24 hours`);
  }
  if (limits.dailyUsdc !== null && BigInt(used?.usdc ?? "0") + add.usdc > limits.dailyUsdc) {
    throw new ApiError("over_key_limit", `this API key's daily limit is ${formatUnits(limits.dailyUsdc, USDC_DECIMALS, USDC_DECIMALS)} USDC per 24 hours`);
  }
}

/** Serialises payout creation per key while its limits are checked. */
export async function keyLimitLock(q: Queryable, keyId: string): Promise<void> {
  await q.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`key-limit:${keyId}`]);
}

/** Holds a payout's amount against its key's limits while it is created; call under keyLimitLock, after checkKeyLimits. */
export async function holdKeyLimit(q: Queryable, keyId: string, hold: { reference: string; kobo: bigint; usdc: bigint }, now: Date): Promise<void> {
  await q.query("delete from key_limit_holds where key_id = $1 and expires_at <= $2", [keyId, now]);
  await q.query(
    `insert into key_limit_holds (key_id, reference, amount_kobo, total_usdc, expires_at) values ($1, $2, $3, $4, $5)
     on conflict (key_id, reference) do update set amount_kobo = excluded.amount_kobo, total_usdc = excluded.total_usdc, expires_at = excluded.expires_at`,
    [keyId, hold.reference, hold.kobo, hold.usdc, new Date(now.getTime() + KEY_HOLD_MS)],
  );
}

/** Lets a hold go: the payout is recorded (and counts itself) or its request failed. */
export async function releaseKeyLimit(q: Queryable, keyId: string, reference: string): Promise<void> {
  await q.query("delete from key_limit_holds where key_id = $1 and reference = $2", [keyId, reference]);
}
