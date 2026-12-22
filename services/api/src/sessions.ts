// Server-side sign-out.
//
// Sign-in tokens are checked by signature, so on their own they stay valid
// until they expire, even after the person signs out. This keeps a short list
// of ended sessions and a per-person "signed out everywhere at" time, and
// refuses any token they cover.
//
// What a "session" is depends on the token:
//   - a wallet (SEP-10) token is one session: its jti;
//   - an email or Google (Privy) token belongs to a Privy session (sid) that
//     keeps minting fresh tokens, so ending the sid ends every token it makes.
// A token without either is keyed by its hash.
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import type { Identity } from "./accounts.js";
import type { Db } from "./db.js";
import { withTransaction } from "./db.js";
import { ApiError } from "./errors.js";
import { TtlCache } from "./ttl-cache.js";

/** How long an ended Privy session is remembered: longer than Privy keeps a session alive by refreshing it. */
const PRIVY_SESSION_MS = 31 * 24 * 60 * 60_000;
/** Sessions already recorded by this process, so most requests make no write. */
const SEEN_MS = 10 * 60_000;

export interface TokenSession {
  /** Stable for the whole session: "stellar:<jti>", "privy:<user>:<sid>" or "token:<sha256>". */
  readonly key: string;
  /** When the token was issued (seconds since 1970), if it says. */
  readonly issuedAt: number | null;
  /** How long to remember this session once ended. */
  readonly rememberUntil: Date;
}

/** Reads the session a token belongs to. Only call this for a token whose signature has been verified. */
export function tokenSession(token: string, identity: Identity, now = Date.now()): TokenSession {
  const claims = decodeJwt(token);
  const issuedAt = typeof claims.iat === "number" ? claims.iat : null;
  const expires = typeof claims.exp === "number" ? claims.exp * 1000 : now + PRIVY_SESSION_MS;
  if (identity.provider === "privy" && typeof claims.sid === "string" && claims.sid.length > 0 && claims.sid.length <= 200) {
    return { key: `privy:${identity.subject}:${claims.sid}`, issuedAt, rememberUntil: new Date(Math.max(expires, now + PRIVY_SESSION_MS)) };
  }
  if (identity.provider === "stellar" && typeof claims.jti === "string" && claims.jti.length > 0 && claims.jti.length <= 200) {
    return { key: `stellar:${claims.jti}`, issuedAt, rememberUntil: new Date(expires) };
  }
  return { key: `token:${createHash("sha256").update(token).digest("hex")}`, issuedAt, rememberUntil: new Date(expires) };
}

export class Sessions {
  readonly #db: Db;
  readonly #seen = new TtlCache<true>({ ttlMs: SEEN_MS, maxEntries: 10_000 });

  constructor(db: Db) {
    this.#db = db;
  }

  /** Refuses a token from a session that was signed out; otherwise notes the session so "everywhere" can end it. */
  async check(userId: string, session: TokenSession): Promise<void> {
    const { rows } = await this.#db.query<{ valid_after: number | null; revoked: boolean }>(
      `select extract(epoch from sessions_valid_after)::float8 as valid_after,
              exists (select 1 from revoked_sessions where session_key = $2) as revoked
         from users where id = $1`,
      [userId, session.key],
    );
    const row = rows[0];
    const signedOutEverywhere = row?.valid_after != null && (session.issuedAt === null || session.issuedAt <= Math.floor(row.valid_after));
    if (!row || row.revoked || signedOutEverywhere) throw new ApiError("unauthorized", "this session was signed out; sign in again");
    if (this.#seen.get(session.key)) return;
    await this.#db.query(
      `insert into user_sessions (session_key, user_id, remember_until) values ($1, $2, $3)
       on conflict (session_key) do update set remember_until = greatest(user_sessions.remember_until, excluded.remember_until)`,
      [session.key, userId, session.rememberUntil],
    );
    this.#seen.set(session.key, true);
  }

  /** Ends one session: this token and, for email or Google, every token its Privy session makes later. */
  async signOut(userId: string, session: TokenSession): Promise<void> {
    await withTransaction(this.#db, async (client) => {
      await client.query(
        "insert into revoked_sessions (session_key, user_id, remember_until) values ($1, $2, $3) on conflict (session_key) do nothing",
        [session.key, userId, session.rememberUntil],
      );
      await client.query("delete from user_sessions where session_key = $1", [session.key]);
      await client.query("delete from revoked_sessions where remember_until < now()");
    });
    this.#seen.delete(session.key);
  }

  /** Ends every session of this person: tokens issued until now, and every session PayLine has seen them use. */
  async signOutEverywhere(userId: string): Promise<void> {
    await withTransaction(this.#db, async (client) => {
      await client.query("update users set sessions_valid_after = now() where id = $1", [userId]);
      await client.query(
        `insert into revoked_sessions (session_key, user_id, remember_until)
           select session_key, user_id, remember_until from user_sessions where user_id = $1 and remember_until > now()
         on conflict (session_key) do nothing`,
        [userId],
      );
      await client.query("delete from user_sessions where user_id = $1 or remember_until < now()", [userId]);
      await client.query("delete from revoked_sessions where remember_until < now()");
    });
  }
}
