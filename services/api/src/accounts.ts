import { newId } from "@payline/shared";
import { withTransaction, type Db, type Queryable } from "./db.js";
import { ApiError } from "./errors.js";

export type Provider = "privy" | "stellar";

/** A verified sign-in: Privy user id (did:privy:...) or Stellar account (G...). */
export interface Identity {
  readonly provider: Provider;
  readonly subject: string;
}

/** Who is calling from the dashboard, and which organization they act for. */
export interface Session {
  readonly userId: string;
  readonly organizationId: string;
  readonly via: Identity;
}

export interface Me {
  readonly userId: string;
  readonly createdAt: Date;
  readonly identities: readonly (Identity & { readonly createdAt: Date })[];
  readonly organization: { readonly id: string; readonly name: string; readonly role: "owner"; readonly kind: AccountKind | null };
  /** Set only from a Privy identity token (setVerifiedEmail), never typed in. */
  readonly email: string | null;
}

export const ACCOUNT_KINDS = ["business", "individual"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

const DEFAULT_ORGANIZATION_NAME = "My organization";

async function organizationOf(q: Queryable, userId: string): Promise<string> {
  const { rows } = await q.query<{ organization_id: string }>(
    "select organization_id from memberships where user_id = $1 order by created_at, organization_id limit 1",
    [userId],
  );
  const row = rows[0];
  if (!row) throw new Error(`user ${userId} has no organization`);
  return row.organization_id;
}

/**
 * Signs in with a verified identity. The first sign-in creates the user, an
 * organization they own, and the identity, together. Concurrent first
 * sign-ins with the same identity are serialised, so exactly one user results.
 */
export async function signIn(db: Db, identity: Identity): Promise<Session> {
  // Most requests are from someone already known and seen within the minute: no write, no lock.
  const known = await db.query<{ user_id: string; recent: boolean }>(
    "select user_id, last_seen_at > now() - interval '1 minute' as recent from identities where provider = $1 and subject = $2",
    [identity.provider, identity.subject],
  );
  const seen = known.rows[0];
  if (seen?.recent) return { userId: seen.user_id, organizationId: await organizationOf(db, seen.user_id), via: identity };
  if (seen) {
    await db.query("update identities set last_seen_at = now() where provider = $1 and subject = $2", [identity.provider, identity.subject]);
    return { userId: seen.user_id, organizationId: await organizationOf(db, seen.user_id), via: identity };
  }
  return withTransaction(db, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${identity.provider}:${identity.subject}`]);
    const found = await client.query<{ user_id: string }>(
      "update identities set last_seen_at = now() where provider = $1 and subject = $2 returning user_id",
      [identity.provider, identity.subject],
    );
    const existing = found.rows[0];
    if (existing) return { userId: existing.user_id, organizationId: await organizationOf(client, existing.user_id), via: identity };

    const userId = newId("us");
    const organizationId = newId("org");
    await client.query("insert into users (id) values ($1)", [userId]);
    await client.query("insert into organizations (id, name) values ($1, $2)", [organizationId, DEFAULT_ORGANIZATION_NAME]);
    await client.query("insert into memberships (organization_id, user_id, role) values ($1, $2, 'owner')", [organizationId, userId]);
    await client.query("insert into identities (provider, subject, user_id) values ($1, $2, $3)", [identity.provider, identity.subject, userId]);
    return { userId, organizationId, via: identity };
  });
}

/**
 * Adds a second sign-in method to a user, for example a Stellar wallet to a
 * Privy account. Proof of the new identity is checked by the caller. An
 * identity that already belongs to someone else is refused, never moved.
 */
export function linkIdentity(db: Db, userId: string, identity: Identity): Promise<void> {
  return withTransaction(db, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${identity.provider}:${identity.subject}`]);
    const owner = await client.query<{ user_id: string }>("select user_id from identities where provider = $1 and subject = $2", [
      identity.provider,
      identity.subject,
    ]);
    const current = owner.rows[0];
    if (current) {
      if (current.user_id === userId) return;
      throw new ApiError("identity_in_use", `this ${identity.provider === "privy" ? "Privy login" : "Stellar account"} already signs in to another Payline account`);
    }
    const same = await client.query("select 1 from identities where user_id = $1 and provider = $2", [userId, identity.provider]);
    if (same.rowCount) throw new ApiError("identity_conflict", `this account already has a ${identity.provider === "privy" ? "Privy login" : "Stellar account"}`);
    await client.query("insert into identities (provider, subject, user_id) values ($1, $2, $3)", [identity.provider, identity.subject, userId]);
  });
}

export async function getMe(db: Db, session: Session): Promise<Me> {
  const user = await db.query<{ created_at: Date; email: string | null }>("select created_at, email from users where id = $1", [session.userId]);
  const identities = await db.query<{ provider: Provider; subject: string; created_at: Date }>(
    "select provider, subject, created_at from identities where user_id = $1 order by created_at, provider",
    [session.userId],
  );
  const organization = await db.query<{ id: string; name: string; kind: AccountKind | null }>("select id, name, kind from organizations where id = $1", [session.organizationId]);
  const userRow = user.rows[0];
  const organizationRow = organization.rows[0];
  if (!userRow || !organizationRow) throw new Error("session points at a missing user or organization");
  return {
    userId: session.userId,
    createdAt: userRow.created_at,
    identities: identities.rows.map((r) => ({ provider: r.provider, subject: r.subject, createdAt: r.created_at })),
    organization: { id: organizationRow.id, name: organizationRow.name, role: "owner", kind: organizationRow.kind },
    email: userRow.email,
  };
}

export async function renameOrganization(db: Db, session: Session, name: string): Promise<void> {
  await db.query("update organizations set name = $2 where id = $1", [session.organizationId, name]);
}

/** Business or individual: chosen at the first sign-in, changeable in Settings. */
export async function setAccountKind(db: Db, session: Session, kind: AccountKind): Promise<void> {
  await db.query("update organizations set kind = $2 where id = $1", [session.organizationId, kind]);
}

/**
 * Records the email Privy vouched for (in a signed identity token) for the
 * signed-in person. The token must belong to a Privy identity of this same
 * person. An email already on another account is refused.
 */
export async function setVerifiedEmail(db: Db, session: Session, privySubject: string, email: string): Promise<void> {
  const owns = await db.query("select 1 from identities where user_id = $1 and provider = 'privy' and subject = $2", [session.userId, privySubject]);
  if (owns.rowCount === 0) throw new ApiError("forbidden", "that Privy sign-in belongs to another account");
  try {
    await db.query("update users set email = $2, email_verified_at = now() where id = $1 and email is distinct from $2", [session.userId, email.toLowerCase()]);
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new ApiError("email_in_use", "this email is already on another PayLine account");
    throw error;
  }
}
