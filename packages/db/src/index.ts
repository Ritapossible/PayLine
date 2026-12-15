// Postgres helpers shared by Payline services. Each service owns one schema
// (the anchor uses `public`, the API uses `api`) and its own migration list.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export type Db = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export interface DbOptions {
  /** Schema to work in; every connection's search_path is set to it. Default: public. */
  readonly schema?: string;
  readonly max?: number;
}

export function createDb(connectionString: string, options: DbOptions = {}): Db {
  const schema = options.schema ?? "public";
  if (!SCHEMA_NAME.test(schema)) throw new Error(`invalid schema name ${schema}`);
  return new pg.Pool({ connectionString, max: options.max ?? 10, options: `-c search_path=${schema}` });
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
    client.release();
  }
  return applied;
}

/** int8 columns arrive as strings from pg; money must become bigint, never Number. */
export function big(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new TypeError(`expected an integer column, got ${String(value)}`);
}
