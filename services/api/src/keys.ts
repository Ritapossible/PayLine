import { createHash, randomBytes } from "node:crypto";
import { newId } from "@payline/shared";
import { withTransaction, type Db } from "./db.js";
import { ApiError } from "./errors.js";
import type { Session } from "./accounts.js";

/** Testnet keys only. A live prefix would need mainnet, which Payline never touches. */
export const KEY_PREFIX = "pl_test_";
const KEY_SHAPE = /^pl_test_[A-Za-z0-9_-]{32}$/;
const MAX_ACTIVE_KEYS = 20;

export interface ApiKey {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  readonly revokedAt: Date | null;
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
}

const toKey = (r: KeyRow): ApiKey => ({
  id: r.id,
  name: r.name,
  hint: r.hint,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  revokedAt: r.revoked_at,
});

const hash = (secret: string): Buffer => createHash("sha256").update(secret).digest();

export const looksLikeKey = (token: string): boolean => token.startsWith(KEY_PREFIX);

/** Creates a key for the session's organization. The secret is returned here and never again. */
export function createKey(db: Db, session: Session, name: string): Promise<{ key: ApiKey; secret: string }> {
  return withTransaction(db, async (client) => {
    // One key creation at a time per organization, so the cap holds under concurrency.
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`keys:${session.organizationId}`]);
    const active = await client.query<{ n: string }>("select count(*) as n from api_keys where organization_id = $1 and revoked_at is null", [
      session.organizationId,
    ]);
    if (Number(active.rows[0]?.n ?? 0) >= MAX_ACTIVE_KEYS) throw new ApiError("too_many_keys", `an organization can have at most ${MAX_ACTIVE_KEYS} active keys; revoke one first`);
    const secret = KEY_PREFIX + randomBytes(24).toString("base64url");
    const { rows } = await client.query<KeyRow>(
      `insert into api_keys (id, organization_id, name, secret_hash, hint, created_by) values ($1, $2, $3, $4, $5, $6)
       returning id, name, hint, created_at, last_used_at, revoked_at`,
      [newId("key"), session.organizationId, name, hash(secret), secret.slice(0, KEY_PREFIX.length + 4), session.userId],
    );
    const row = rows[0];
    if (!row) throw new Error("insert returned no row");
    return { key: toKey(row), secret };
  });
}

export async function listKeys(db: Db, session: Session): Promise<ApiKey[]> {
  const { rows } = await db.query<KeyRow>(
    "select id, name, hint, created_at, last_used_at, revoked_at from api_keys where organization_id = $1 order by created_at desc, id desc",
    [session.organizationId],
  );
  return rows.map(toKey);
}

/** Revokes a key at once. Revoking twice is harmless; another organization's key reads as not found. */
export async function revokeKey(db: Db, session: Session, id: string): Promise<ApiKey> {
  const { rows } = await db.query<KeyRow>(
    `update api_keys set revoked_at = coalesce(revoked_at, now()) where id = $1 and organization_id = $2
     returning id, name, hint, created_at, last_used_at, revoked_at`,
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
