// The hosted demo payroll: one button on the website pays the seeded demo team
// from a small testnet treasury, so anyone can watch a real run_payroll land
// without a wallet.
//
// The API holds that treasury's secret (API_DEMO_PAYROLL_SECRET), so the key is
// fenced in code, not by trust:
//   - it is the demo business's own account and must NOT be the registry's
//     admin (operator), so it can't touch the bank-proof gate. It is an
//     employer like any other: whoever held it could invite and pay their own
//     payee, so the most a stolen key costs is the demo's small testnet
//     balance (capped by the monitor's top-up, never real money). It can never
//     redirect anyone's pay or touch another business's payees;
//   - it signs only what PayrollService prepared for it: one run_payroll call
//     on this registry, nothing else (checked here before signing);
//   - the run is fixed by the server: the first few ready payees, a fixed
//     gross each; the caller chooses nothing;
//   - runs are spaced out and capped per day across every caller, and the
//     treasury holds only a small testnet balance.
import { Address, FeeBumpTransaction, Keypair, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { withTransaction, type Db } from "@payline/db";
import { feeBump, needsFeeBump } from "@payline/stellar";
import type { Session } from "./accounts.js";
import { ApiError } from "./errors.js";
import type { PayrollRun, PayrollService, PreparedTx } from "./payroll.js";

export interface DemoPayrollOptions {
  readonly db: Db;
  readonly payroll: PayrollService;
  /** The demo business's account, not the registry's admin. */
  readonly treasury: Keypair;
  readonly contractId: string;
  readonly networkPassphrase: string;
  /** Gross pay per payee, in USDC stroops. */
  readonly grossUsdc: bigint;
  /** At most this many payees per run (the first ones ready, by payee id). */
  readonly maxPayees: number;
  /** Shortest time between two runs, across every caller. */
  readonly minIntervalMs: number;
  /** Most runs in any 24 hours, across every caller. */
  readonly maxRunsPerDay: number;
}

export interface DemoPayrollStatus {
  readonly treasury: string;
  readonly usdcBalance: bigint;
  readonly grossUsdc: bigint;
  /** Payees the next run would pay. */
  readonly readyPayees: number;
  readonly runsToday: number;
  readonly maxRunsPerDay: number;
  /** When the next run is allowed; null when it is allowed now. */
  readonly nextRunAt: Date | null;
}

const DAY_MS = 86_400_000;

interface Recent {
  readonly count: number;
  readonly last: Date | null;
  readonly now: Date;
}

export class DemoPayrollService {
  readonly #o: DemoPayrollOptions;

  constructor(o: DemoPayrollOptions) {
    if (o.grossUsdc <= 0n) throw new Error("the demo payroll's gross must be more than 0");
    if (o.maxPayees < 1 || o.maxPayees > 10) throw new Error("the demo payroll pays 1 to 10 payees");
    if (o.maxRunsPerDay < 1) throw new Error("the demo payroll needs at least one run a day");
    this.#o = o;
  }

  get treasury(): string {
    return this.#o.treasury.publicKey();
  }

  /** The employer's session: the organization that signed in with the treasury (pnpm seed:demo does). */
  async #session(): Promise<Session> {
    const account = this.treasury;
    const { rows } = await this.#o.db.query<{ user_id: string; organization_id: string }>(
      `select m.user_id, m.organization_id from identities i join memberships m on m.user_id = i.user_id
        where i.provider = 'stellar' and i.subject = $1 limit 1`,
      [account],
    );
    const row = rows[0];
    if (!row) throw new ApiError("demo_not_ready", "the demo employer has not been set up on this API yet (pnpm seed:demo)");
    const session: Session = { userId: row.user_id, organizationId: row.organization_id, via: { provider: "stellar", subject: account } };
    // The demo business pays from this key. It must not also be the operator (which can set the bank-proof
    // gate), and the API signs nothing with it but run_payroll (assertRunPayrollOnly).
    const config = await this.#o.payroll.employer(session, { setUp: true });
    if (config.account !== account) throw new ApiError("demo_not_ready", `the demo business pays from ${config.account}, not from API_DEMO_PAYROLL_SECRET`);
    if (config.admin === account) {
      throw new ApiError("demo_not_ready", "the demo treasury is also the registry's operator (admin); the hosted demo needs a separate one");
    }
    return session;
  }

  async #lines(session: Session): Promise<{ payeeId: number; grossUsdc: bigint }[]> {
    const payees = await this.#o.payroll.listPayees(session);
    return payees
      .filter((v) => v.payee.accepted && v.payee.active && v.destination !== null)
      .sort((a, b) => a.payee.id - b.payee.id)
      .slice(0, this.#o.maxPayees)
      .map((v) => ({ payeeId: v.payee.id, grossUsdc: this.#o.grossUsdc }));
  }

  /** Runs in the last 24 hours, by the database's clock (the one payroll_runs.created_at uses, shared by every API copy). */
  async #recent(organizationId: string, db: Pick<Db, "query"> = this.#o.db): Promise<Recent> {
    const { rows } = await db.query<{ count: string; last: Date | null; now: Date }>(
      `select count(*) as count, max(created_at) as last, now() as now from payroll_runs
        where organization_id = $1 and created_at > now() - make_interval(secs => $2)`,
      [organizationId, DAY_MS / 1000],
    );
    return { count: Number(rows[0]?.count ?? 0), last: rows[0]?.last ?? null, now: rows[0]?.now ?? new Date() };
  }

  #nextRunAt(recent: Recent): Date | null {
    const now = recent.now.getTime();
    if (recent.count >= this.#o.maxRunsPerDay) return new Date(now + this.#o.minIntervalMs);
    if (recent.last && now - recent.last.getTime() < this.#o.minIntervalMs) return new Date(recent.last.getTime() + this.#o.minIntervalMs);
    return null;
  }

  async status(): Promise<DemoPayrollStatus> {
    const session = await this.#session();
    const [treasury, lines, recent] = await Promise.all([this.#o.payroll.treasury(session), this.#lines(session), this.#recent(session.organizationId)]);
    return {
      treasury: treasury.account,
      usdcBalance: treasury.usdcBalance,
      grossUsdc: this.#o.grossUsdc,
      readyPayees: lines.length,
      runsToday: recent.count,
      maxRunsPerDay: this.#o.maxRunsPerDay,
      nextRunAt: this.#nextRunAt(recent),
    };
  }

  /** Runs one demo payroll: preview, sign each run_payroll chunk with the treasury, submit. */
  async run(): Promise<PayrollRun> {
    const session = await this.#session();
    // One demo run at a time, across every copy of the API; the spacing check and the run share the lock.
    const previewed = await withTransaction(this.#o.db, async (client) => {
      const { rows } = await client.query<{ locked: boolean }>("select pg_try_advisory_xact_lock(hashtextextended('payline:demo_payroll', 0)) as locked");
      if (!rows[0]?.locked) throw new ApiError("rate_limited", "a demo payroll is running now; try again in a minute");
      const next = this.#nextRunAt(await this.#recent(session.organizationId, client));
      if (next) throw new ApiError("rate_limited", `the demo payroll runs again at ${next.toISOString()}`);
      const lines = await this.#lines(session);
      if (lines.length === 0) throw new ApiError("demo_not_ready", "no demo payee has accepted yet (pnpm seed:demo)");
      return this.#o.payroll.preview(session, lines);
    });
    for (const prepared of previewed.transactions) {
      if (prepared.status !== "prepared") continue;
      const envelope = this.#sign(prepared);
      await this.#o.payroll.submitTransaction(session, prepared.id, envelope);
    }
    return this.#o.payroll.getRun(session, previewed.id);
  }

  /** Signs a prepared transaction only if it is exactly one run_payroll call on this registry, from the treasury. */
  #sign(prepared: PreparedTx): string {
    if (prepared.kind !== "run_payroll") throw new Error(`the demo treasury signs only run_payroll, not ${prepared.kind}`);
    const tx = assertRunPayrollOnly(prepared.xdr, this.#o.networkPassphrase, this.#o.contractId, this.treasury);
    tx.sign(this.#o.treasury);
    if (!needsFeeBump(tx)) return tx.toXDR();
    // Testnet's rent is above a plain transaction's fee cap: the treasury pays its own fee bump.
    const bump = feeBump(tx, this.treasury, this.#o.networkPassphrase);
    bump.sign(this.#o.treasury);
    return bump.toXDR();
  }
}

/** Parses a transaction and checks it is one run_payroll call on `contractId`, sent by `source`. */
export function assertRunPayrollOnly(envelope: string, passphrase: string, contractId: string, source: string): Transaction {
  const parsed = TransactionBuilder.fromXDR(envelope, passphrase);
  if (parsed instanceof FeeBumpTransaction) throw new Error("refusing to sign a fee bump");
  const tx = parsed;
  if (tx.source !== source) throw new Error(`refusing to sign a transaction from ${tx.source}`);
  if (tx.operations.length !== 1) throw new Error("refusing to sign more than one operation");
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || (op.source !== undefined && op.source !== source)) throw new Error("refusing to sign anything but a contract call");
  const func = op.func;
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("refusing to sign anything but a contract call");
  const call = func.invokeContract;
  const target = Address.fromScAddress(call.contractAddress).toString();
  const name = call.functionName.toString();
  if (target !== contractId || name !== "run_payroll") throw new Error(`refusing to sign ${name} on ${target}`);
  return tx;
}
