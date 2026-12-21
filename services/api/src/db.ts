import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb as createPool, migrate as runMigrations, type Db, type DbOptions } from "@payline/db";

export { big, withTransaction, type Db, type Queryable } from "@payline/db";

/** The API keeps its tables in their own schema, apart from the anchor's. */
export const SCHEMA = "api";
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "db", "migrations");
export const LOCK_MIGRATE = 0x70_6c_61_01;
export const LOCK_WORKER = 0x70_6c_61_02;
/** One relayer send at a time across every copy of the API (passkey wallets' sponsored calls). */
export const LOCK_RELAYER = 0x70_6c_61_03;

export function createDb(connectionString: string, options: Omit<DbOptions, "schema"> = {}): Db {
  return createPool(connectionString, { ...options, schema: SCHEMA });
}

export function migrate(db: Db): Promise<string[]> {
  return runMigrations(db, { dir: MIGRATIONS_DIR, lock: LOCK_MIGRATE });
}

/**
 * Runs `work` holding a session advisory lock on a connection of its own,
 * waiting at most `waitMs` for it. The lock is released (or dies with the
 * connection) when the work ends, however it ends.
 */
export async function withAdvisoryLock<T>(db: Db, key: number, work: () => Promise<T>, waitMs = 60_000): Promise<T> {
  const client = await db.connect();
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken = error;
  };
  client.on("error", onError);
  try {
    await client.query("select set_config('lock_timeout', $1, false)", [`${waitMs}ms`]);
    await client.query("select set_config('statement_timeout', $1, false)", [`${waitMs + 5_000}ms`]);
    await client.query("select pg_advisory_lock($1)", [key]);
    try {
      return await work();
    } finally {
      await client.query("select pg_advisory_unlock($1)", [key]).catch((error: unknown) => {
        broken = error instanceof Error ? error : new Error(String(error));
      });
    }
  } catch (error) {
    broken ??= error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    client.off("error", onError);
    // A connection whose session settings were changed, or that failed, is not handed back for reuse.
    client.release(broken ?? true);
  }
}
