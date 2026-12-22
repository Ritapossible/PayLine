// What PayLine's passkey relayer may spend on network fees, held in Postgres so
// the limits hold across every copy of the API. Every fee the relayer pays is
// counted here before the transaction is built: sponsored calls (counted per
// person and in total) and passkey wallet deploys (counted per IP and in total;
// each person gets one wallet anyway). Each charge is the transaction's maximum
// fee, so the counts are an upper bound on what was actually spent.
import { withTransaction, type Db, type Queryable } from "@payline/db";
import { ApiError } from "./errors.js";

export interface RelayerLimits {
  /** Most the relayer pays for one person's calls per rolling 24 hours, in stroops. */
  readonly perUserDailyStroops: bigint;
  /** Most the relayer pays in total, for everyone, per rolling 24 hours, in stroops. */
  readonly totalDailyStroops: bigint;
  /** New passkey wallets per IP address per rolling 24 hours. */
  readonly walletsPerIpDaily: number;
}

export type RelayerCharge =
  | { readonly purpose: "call"; readonly userId: string; readonly preparedTxId: string; readonly stroops: bigint }
  | { readonly purpose: "wallet_deploy"; readonly userId: string; readonly ip: string; readonly stroops: bigint };

const DAY_MS = 24 * 60 * 60_000;

export class RelayerBudget {
  readonly #db: Db;
  readonly #limits: RelayerLimits;
  readonly #now: () => Date;

  constructor(o: { db: Db; limits: RelayerLimits; now?: () => Date }) {
    this.#db = o.db;
    this.#limits = o.limits;
    this.#now = o.now ?? (() => new Date());
  }

  get limits(): RelayerLimits {
    return this.#limits;
  }

  /**
   * Counts a fee before it is spent, or refuses it. One lock for every charge,
   * so two copies of the API can never both take the last of a budget.
   * Returns the charge's id, to release it if nothing was sent.
   */
  async charge(c: RelayerCharge): Promise<string> {
    const since = new Date(this.#now().getTime() - DAY_MS);
    return withTransaction(this.#db, async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended('relayer-fees', 0))");
      // The most specific limit first, so the caller learns the reason that applies to them.
      if (c.purpose === "call") {
        const mine = await sum(client, "purpose = 'call' and user_id = $2 and created_at > $1", [since, c.userId]);
        if (mine + c.stroops > this.#limits.perUserDailyStroops) {
          throw new ApiError("relayer_budget_exceeded", "PayLine's relayer has paid this account's network fees up to its daily budget; try again tomorrow");
        }
      } else {
        const fromIp = await client.query<{ n: string }>(
          "select count(*)::text as n from relayer_fees where purpose = 'wallet_deploy' and ip = $2 and created_at > $1",
          [since, c.ip],
        );
        if (Number(fromIp.rows[0]?.n ?? "0") >= this.#limits.walletsPerIpDaily) {
          throw new ApiError("rate_limited", "too many passkey wallets were created from this network today; try again tomorrow");
        }
      }
      const total = await sum(client, "created_at > $1", [since]);
      if (total + c.stroops > this.#limits.totalDailyStroops) {
        throw new ApiError("relayer_budget_exceeded", "PayLine's relayer has paid its network fee budget for today, for everyone; try again later");
      }
      const inserted = await client.query<{ id: string }>(
        `insert into relayer_fees (user_id, prepared_tx_id, stroops, purpose, ip, created_at)
         values ($1, $2, $3, $4, $5, $6) returning id::text`,
        [c.userId, c.purpose === "call" ? c.preparedTxId : null, c.stroops, c.purpose, c.purpose === "wallet_deploy" ? c.ip : null, this.#now()],
      );
      const id = inserted.rows[0]?.id;
      if (!id) throw new Error("relayer fee was not recorded");
      return id;
    });
  }

  /** Gives back a charge whose transaction was never sent. */
  async release(chargeId: string): Promise<void> {
    await this.#db.query("delete from relayer_fees where id = $1", [chargeId]);
  }

  /** What the relayer has committed to in the last 24 hours, in stroops, for /health. */
  async spentToday(): Promise<bigint> {
    return sum(this.#db, "created_at > $1", [new Date(this.#now().getTime() - DAY_MS)]);
  }
}

async function sum(q: Queryable, where: string, params: unknown[]): Promise<bigint> {
  const { rows } = await q.query<{ total: string }>(`select coalesce(sum(stroops), 0)::text as total from relayer_fees where ${where}`, params);
  return BigInt(rows[0]?.total ?? "0");
}
