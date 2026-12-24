// Invites by email. A business types a worker's email; PayLine finds that
// person's own account by the email Privy verified for them, and the on-chain
// invite names the address from their account: their passkey wallet, else
// their Stellar sign-in. The employer never types or chooses the address, so
// inviting by email can't be used to point someone's pay elsewhere.
import { newId } from "@payline/shared";
import type { Session } from "./accounts.js";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";
import type { PayrollService, PreparedTx } from "./payroll.js";

/**
 * waiting_for_signup / waiting_for_wallet / ready: the invitee's progress. sending: the employer
 * signed the on-chain invite and it is on its way. sent: it succeeded on chain. An invite prepared
 * but never signed, or one that failed or expired, is ready again. accepted: the invitee accepted
 * the on-chain invite (their accept_invite succeeded), so there is nothing left for them to do.
 */
export const INVITE_STATES = ["waiting_for_signup", "waiting_for_wallet", "ready", "sending", "sent", "accepted"] as const;
export type InviteState = (typeof INVITE_STATES)[number];

export interface EmailInvite {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly state: InviteState;
  /** The address the on-chain invite will name (or named), from the invitee's own account. */
  readonly owner: string | null;
  readonly sentTxId: string | null;
  readonly createdAt: Date;
}

/** An invite as the invitee sees it. */
export interface ReceivedInvite {
  readonly id: string;
  readonly organization: string;
  readonly state: InviteState;
  readonly createdAt: Date;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** Open invites one business may have at once. */
export const MAX_OPEN_INVITES = 200;

interface Row {
  id: string;
  email: string;
  name: string | null;
  sent_owner: string | null;
  sent_tx_id: string | null;
  tx_status: string | null;
  accepted: boolean;
  created_at: Date;
  user_id: string | null;
  passkey: string | null;
  stellar: string | null;
}

const SELECT = `
  select i.id, i.email, i.name, i.sent_owner, i.sent_tx_id, t.status as tx_status,
         exists (select 1 from prepared_txs a where a.kind = 'accept_invite' and a.status = 'succeeded'
                 and t.status = 'succeeded' and a.payee_id = t.payee_id) as accepted, i.created_at, u.id as user_id,
         (select contract_id from passkey_wallets w where w.user_id = u.id and w.status = 'ready') as passkey,
         (select subject from identities d where d.user_id = u.id and d.provider = 'stellar') as stellar
  from email_invites i left join users u on u.email = i.email left join prepared_txs t on t.id = i.sent_tx_id`;

function toInvite(r: Row): EmailInvite {
  const current = r.passkey ?? r.stellar;
  const onChain = r.tx_status === "succeeded" ? (r.accepted ? "accepted" : "sent") : r.tx_status === "submitting" || r.tx_status === "pending" ? "sending" : null;
  const state: InviteState = onChain ?? (!r.user_id ? "waiting_for_signup" : current ? "ready" : "waiting_for_wallet");
  // The address an invite on its way (or sent) names; otherwise the one sending it now would name.
  const owner = onChain ? r.sent_owner : current;
  return { id: r.id, email: r.email, name: r.name, state, owner, sentTxId: onChain ? r.sent_tx_id : null, createdAt: r.created_at };
}

export class EmailInviteService {
  constructor(private readonly o: { readonly db: Db; readonly payroll?: PayrollService }) {}

  async #requireBusiness(session: Session): Promise<void> {
    const { rows } = await this.o.db.query<{ kind: string | null }>("select kind from organizations where id = $1", [session.organizationId]);
    if (rows[0]?.kind !== "business") throw new ApiError("forbidden", "only a business account invites people; switch to a business account in Settings");
  }

  async create(session: Session, input: { email: string; name: string | null }): Promise<{ invite: EmailInvite; created: boolean }> {
    await this.#requireBusiness(session);
    const email = input.email.trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) throw new ApiError("invalid_request", "email must be an email address");
    const mine = await this.o.db.query<{ email: string | null }>("select email from users where id = $1", [session.userId]);
    if (mine.rows[0]?.email === email) throw new ApiError("invalid_request", "you can't invite yourself");
    const open = await this.o.db.query<{ n: number }>("select count(*)::int as n from email_invites where organization_id = $1 and cancelled_at is null", [session.organizationId]);
    if ((open.rows[0]?.n ?? 0) >= MAX_OPEN_INVITES) throw new ApiError("invalid_request", `a business can have at most ${MAX_OPEN_INVITES} open invites`);
    const inserted = await this.o.db.query<{ id: string }>(
      `insert into email_invites (id, organization_id, email, name, created_by) values ($1, $2, $3, $4, $5)
       on conflict (organization_id, email) where cancelled_at is null do nothing returning id`,
      [newId("inv"), session.organizationId, email, input.name?.trim() || null, session.userId],
    );
    const id = inserted.rows[0]?.id;
    if (id) return { invite: await this.get(session, id), created: true };
    const { rows } = await this.o.db.query<Row>(`${SELECT} where i.organization_id = $1 and i.email = $2 and i.cancelled_at is null`, [session.organizationId, email]);
    if (!rows[0]) throw new Error("email invite vanished after a conflict");
    return { invite: toInvite(rows[0]), created: false };
  }

  async get(session: Session, id: string): Promise<EmailInvite> {
    const { rows } = await this.o.db.query<Row>(`${SELECT} where i.id = $1 and i.organization_id = $2 and i.cancelled_at is null`, [id, session.organizationId]);
    if (!rows[0]) throw new ApiError("not_found", "no such invite");
    return toInvite(rows[0]);
  }

  async list(session: Session): Promise<EmailInvite[]> {
    const { rows } = await this.o.db.query<Row>(`${SELECT} where i.organization_id = $1 and i.cancelled_at is null order by i.created_at desc`, [session.organizationId]);
    return rows.map(toInvite);
  }

  async cancel(session: Session, id: string): Promise<void> {
    const { rowCount } = await this.o.db.query("update email_invites set cancelled_at = now() where id = $1 and organization_id = $2 and cancelled_at is null", [id, session.organizationId]);
    if (rowCount === 0) throw new ApiError("not_found", "no such invite");
  }

  /**
   * Prepares the on-chain invite for the employer to sign, naming the address
   * from the invitee's own account. Needs this business to run the payroll
   * contract. Preparing again replaces an earlier one that was never signed, or that failed or
   * expired; one on its way or already on chain is refused, so no one is invited twice.
   */
  async send(session: Session, id: string): Promise<PreparedTx> {
    const invite = await this.get(session, id);
    if (invite.state === "sent" || invite.state === "accepted") throw new ApiError("invite_already_sent", `${invite.email} is already invited on chain`);
    if (invite.state === "sending") throw new ApiError("invite_already_sent", `the invite to ${invite.email} is on its way; wait for it to finish`);
    if (invite.state === "waiting_for_signup") throw new ApiError("invalid_request", `${invite.email} hasn't joined PayLine yet; share the sign-up link with them`);
    if (invite.state === "waiting_for_wallet") throw new ApiError("invalid_request", `${invite.email} has joined but has no wallet yet; they make one on their Wallet page`);
    const { rows } = await this.o.db.query<Row>(`${SELECT} where i.id = $1`, [id]);
    const row = rows[0];
    const owner = row ? (row.passkey ?? row.stellar) : null;
    if (!owner) throw new ApiError("invalid_request", `${invite.email} has no wallet yet`);
    if (!this.o.payroll) throw new ApiError("forbidden", "payroll is not set up on this server");
    const prepared = await this.o.payroll.prepareInvite(session, { owner, kind: "human", agent: null });
    await this.o.db.query("update email_invites set sent_owner = $2, sent_tx_id = $3, sent_at = now() where id = $1", [id, owner, prepared.id]);
    return prepared;
  }

  /** Open invites for the signed-in person's verified email, from any business. */
  async received(session: Session): Promise<ReceivedInvite[]> {
    const { rows } = await this.o.db.query<Row & { organization: string }>(
      `${SELECT.replace("select i.id,", "select o.name as organization, i.id,")} join organizations o on o.id = i.organization_id
       where u.id = $1 and i.cancelled_at is null order by i.created_at desc limit 50`,
      [session.userId],
    );
    return rows.map((r) => ({ id: r.id, organization: r.organization, state: toInvite(r).state, createdAt: r.created_at }));
  }
}

export const emailInviteBody = (i: EmailInvite) => ({
  id: i.id,
  email: i.email,
  name: i.name,
  state: i.state,
  owner: i.owner,
  sent_tx_id: i.sentTxId,
  created_at: i.createdAt.toISOString(),
});
