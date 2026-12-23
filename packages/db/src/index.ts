// Postgres helpers shared by Payline services. Each service owns one schema
// (the anchor uses `public`, the API uses `api`) and its own migration list.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export type Db = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** How long to wait for a new connection before giving up. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
/** The longest any one statement may run before Postgres cancels it. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;

export interface DbOptions {
  /** Schema to work in; every connection's search_path is set to it. Default: public. */
  readonly schema?: string;
  readonly max?: number;
  /** Milliseconds to wait for a connection (default 10 s), so a down database fails a request instead of hanging it. */
  readonly connectTimeoutMs?: number;
  /** Postgres statement_timeout in milliseconds (default 30 s); 0 turns it off. */
  readonly statementTimeoutMs?: number;
  /**
   * Called when an idle pooled connection fails (the database restarted, the
   * network dropped). The pool drops that connection and opens a new one when
   * needed; without a listener the error would crash the process. Default: log it.
   */
  readonly onError?: (error: Error) => void;
}

const logPoolError = (error: Error) => console.error(`${new Date().toISOString()} postgres connection error: ${error.message}`);

export function createDb(connectionString: string, options: DbOptions = {}): Db {
  const schema = options.schema ?? "public";
  if (!SCHEMA_NAME.test(schema)) throw new Error(`invalid schema name ${schema}`);
  const statementTimeout = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  const connectTimeout = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  if (!Number.isInteger(statementTimeout) || statementTimeout < 0) throw new Error("statementTimeoutMs must be a whole number of milliseconds");
  if (!Number.isInteger(connectTimeout) || connectTimeout < 0) throw new Error("connectTimeoutMs must be a whole number of milliseconds");
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: connectTimeout,
    options: `-c search_path=${schema} -c statement_timeout=${statementTimeout}`,
  });
  pool.on("error", options.onError ?? logPoolError);
  return pool;
}

export async function withTransaction<T>(db: Db, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface MigrateOptions {
  /** Directory of `NNN_name.sql` files, applied in name order. */
  readonly dir: string;
  /** Advisory lock key, unique per service, so only one process migrates at a time. */
  readonly lock: number;
}

/**
 * Applies every migration file not yet recorded in `schema_migrations` (in the
 * connection's schema, created if missing), each in its own transaction.
 */
export async function migrate(db: Db, options: MigrateOptions): Promise<string[]> {
  const files = (await readdir(options.dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  const client = await db.connect();
  try {
    // A migration may run long, and waiting for another copy's migration may too.
    await client.query("set statement_timeout = 0");
    await client.query("select pg_advisory_lock($1)", [options.lock]);
    const { rows } = await client.query<{ schema: string }>("select current_setting('search_path') as schema");
    const schema = rows[0]?.schema ?? "public";
    if (!SCHEMA_NAME.test(schema)) throw new Error(`unexpected search_path ${schema}`);
    await client.query(`create schema if not exists ${schema}`);
    await client.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const done = new Set((await client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(join(options.dir, file), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`migration ${file} failed`, { cause: error });
      }
      applied.push(file);
    }
  } finally {
    await client.query("select pg_advisory_unlock($1)", [options.lock]).catch(() => undefined);
    await client.query("reset statement_timeout").catch(() => undefined);
    client.release();
  }
  return applied;
}

/**
 * Leadership for a background worker: one process at a time holds a
 * session-level advisory lock on a connection of its own. The lock lives as
 * long as that connection, so the holder checks it on every pass (`held()`)
 * and must stop working when it is lost (the connection dropped, Postgres
 * restarted): another copy may already have taken over. Standbys poll with
 * pg_try_advisory_lock instead of blocking, so they still shut down cleanly.
 */
export class Leadership {
  readonly #client: pg.PoolClient;
  readonly #key: bigint;
  #lost: Error | null = null;
  #released = false;

  private constructor(client: pg.PoolClient, key: bigint) {
    this.#client = client;
    this.#key = key;
    client.on("error", (error: Error) => {
      this.#lost = error;
    });
  }

  /** Tries once. Returns the leadership, or null when another process holds the lock. */
  static async tryAcquire(db: Db, key: number | bigint): Promise<Leadership | null> {
    const client = await db.connect();
    const leadership = new Leadership(client, BigInt(key));
    try {
      const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1::bigint) as ok", [String(key)]);
      if (rows[0]?.ok) return leadership;
      leadership.#released = true;
      client.release();
      return null;
    } catch (error) {
      leadership.#released = true;
      client.release(error instanceof Error ? error : true);
      throw error;
    }
  }

  /**
   * Polls until this process holds the lock, or the signal aborts (null). A
   * failed attempt (database down) is reported and retried.
   */
  static async acquire(
    db: Db,
    key: number | bigint,
    o: { signal?: AbortSignal; pollMs?: number; onError?: (error: unknown) => void } = {},
  ): Promise<Leadership | null> {
    const pollMs = o.pollMs ?? 5_000;
    while (!o.signal?.aborted) {
      try {
        const got = await Leadership.tryAcquire(db, key);
        if (got) return got;
      } catch (error) {
        o.onError?.(error);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, pollMs);
        function done() {
          clearTimeout(timer);
          o.signal?.removeEventListener("abort", done);
          resolve();
        }
        o.signal?.addEventListener("abort", done, { once: true });
      });
    }
    return null;
  }

  #checking: Promise<boolean> | null = null;

  /**
   * True while the lock is still held on its own connection. Never throws.
   * Callers at the same moment (each worker loop asks before its step) share
   * one check: a pg client runs one query at a time.
   */
  held(): Promise<boolean> {
    if (this.#lost || this.#released) return Promise.resolve(false);
    this.#checking ??= this.#check().finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #check(): Promise<boolean> {
    const key = this.#key;
    const classid = (key >> 32n) & 0xffffffffn;
    const objid = key & 0xffffffffn;
    try {
      const { rows } = await this.#client.query<{ ok: boolean }>(
        `select exists (
           select 1 from pg_locks
           where locktype = 'advisory' and pid = pg_backend_pid() and granted
             and classid = $1::bigint::oid and objid = $2::bigint::oid and objsubid = 1
         ) as ok`,
        [classid.toString(), objid.toString()],
      );
      return rows[0]?.ok === true;
    } catch (error) {
      this.#lost = error instanceof Error ? error : new Error(String(error));
      return false;
    }
  }

  /** Why the lock was lost, when it was. */
  get lostReason(): Error | null {
    return this.#lost;
  }

  /** Gives the lock up and returns the connection (a broken one is closed). */
  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    // Let a check already running on the connection finish before the connection is handed back.
    await this.#checking?.catch(() => undefined);
    if (this.#lost) {
      this.#client.release(this.#lost);
      return;
    }
    try {
      await this.#client.query("select pg_advisory_unlock_all()");
      this.#client.release();
    } catch (error) {
      this.#client.release(error instanceof Error ? error : true);
    }
  }
}

/** int8 columns arrive as strings from pg; money must become bigint, never Number. */
export function big(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError(`expected an integer column, got ${String(value)}`);
}
