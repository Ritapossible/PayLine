/**
 * Worker leadership. Only one anchor process may run the worker at a time; it
 * holds a session-level Postgres advisory lock on a dedicated connection.
 *
 * - Standbys poll with pg_try_advisory_lock, so they never block and stop
 *   cleanly on SIGTERM.
 * - The lock connection has its own error listener: a dropped connection
 *   (which releases the lock) is noticed instead of crashing the process.
 * - The leader checks before every tick that its connection is alive and
 *   still holds the lock. If not, another process may already be the worker,
 *   so the caller must stop at once (main.ts exits and the host restarts it).
 */
import type pg from "pg";
import type { Db } from "./db/index.js";

const CHECK_TIMEOUT_MS = 10_000;

export class WorkerLock {
  readonly #db: Db;
  readonly #key: number;
  readonly #log: (message: string) => void;
  #client: pg.PoolClient | undefined;
  #lost: string | undefined;

  constructor(db: Db, key: number, log: (message: string) => void = () => undefined) {
    this.#db = db;
    this.#key = key;
    this.#log = log;
  }

  /** Why leadership was lost, once it was. */
  get lost(): string | undefined {
    return this.#lost;
  }

  get held(): boolean {
    return this.#client !== undefined && this.#lost === undefined;
  }

  /** Takes the lock if it is free. Never waits for it. */
  async tryAcquire(): Promise<boolean> {
    if (this.#client) return this.#lost === undefined;
    const client = await this.#db.connect();
    const onError = (error: Error) => {
      this.#lost ??= `lock connection error: ${error.message}`;
      this.#log(`worker lock: ${this.#lost}`);
    };
    client.on("error", onError);
    try {
      const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [this.#key]);
      if (rows[0]?.ok === true) {
        this.#client = client;
        this.#lost = undefined;
        return true;
      }
    } catch (error) {
      client.off("error", onError);
      client.release(error instanceof Error ? error : true);
      throw error;
    }
    client.off("error", onError);
    client.release();
    return false;
  }

  /**
   * Whether this process still holds the lock: its connection answers, and
   * Postgres still lists the lock as held by that connection.
   */
  async verify(): Promise<boolean> {
    const client = this.#client;
    if (!client || this.#lost !== undefined) return false;
    try {
      const check = client.query<{ held: boolean }>(
        `select exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted
           and objsubid = 1 and ((classid::bigint << 32) | objid::bigint) = $1) as held`,
        [this.#key],
      );
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${CHECK_TIMEOUT_MS / 1000}s`)), CHECK_TIMEOUT_MS);
      });
      const { rows } = await Promise.race([check, timeout]).finally(() => clearTimeout(timer));
      if (rows[0]?.held === true) return true;
      this.#lost ??= "the advisory lock is no longer held";
    } catch (error) {
      this.#lost ??= `lock check failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.#log(`worker lock: ${this.#lost}`);
    return false;
  }

  /** Releases the lock and its connection. Safe to call more than once. */
  async release(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    if (!client) return;
    if (this.#lost === undefined) await client.query("select pg_advisory_unlock($1)", [this.#key]).catch(() => undefined);
    // A connection that errored is destroyed rather than returned to the pool.
    client.release(this.#lost === undefined ? undefined : true);
  }
}
