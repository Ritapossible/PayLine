import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb as createPool, migrate as runMigrations, type Db, type DbOptions } from "@payline/db";

export { big, withTransaction, type Db, type Queryable } from "@payline/db";

/** The API keeps its tables in their own schema, apart from the anchor's. */
export const SCHEMA = "api";
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "db", "migrations");
export const LOCK_MIGRATE = 0x70_6c_61_01;
export const LOCK_WORKER = 0x70_6c_61_02;

export function createDb(connectionString: string, options: Omit<DbOptions, "schema"> = {}): Db {
  return createPool(connectionString, { ...options, schema: SCHEMA });
}

export function migrate(db: Db): Promise<string[]> {
  return runMigrations(db, { dir: MIGRATIONS_DIR, lock: LOCK_MIGRATE });
}
