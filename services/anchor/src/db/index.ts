import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate as runMigrations, type Db } from "@payline/db";

export { big, createDb, withTransaction, type Db, type Queryable } from "@payline/db";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");
/** Arbitrary constants: one migrator and one settler at a time across processes. */
export const LOCK_MIGRATE = 0x70_6c_6e_01;
export const LOCK_WORKER = 0x70_6c_6e_02;

/** Applies the anchor's migrations (schema `public`). */
export function migrate(db: Db): Promise<string[]> {
  return runMigrations(db, { dir: MIGRATIONS_DIR, lock: LOCK_MIGRATE });
}
