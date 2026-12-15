import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { big, createDb, migrate, withTransaction, type Db } from "../src/index.js";

// Reads TEST_DATABASE_URL from the repo's .env when it is not already set.
const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.env");
if (!process.env["TEST_DATABASE_URL"] && existsSync(envFile)) {
  const line = readFileSync(envFile, "utf8").split("\n").find((l) => l.startsWith("TEST_DATABASE_URL="));
  if (line) process.env["TEST_DATABASE_URL"] = line.slice("TEST_DATABASE_URL=".length).trim();
}
const url = process.env["TEST_DATABASE_URL"];
const SCHEMA = "db_pkg_test";

describe("big", () => {
  it("accepts integer strings, bigints and safe integers only", () => {
    expect(big("361516854")).toBe(361_516_854n);
    expect(big("-5")).toBe(-5n);
    expect(big(7n)).toBe(7n);
    expect(big(42)).toBe(42n);
    expect(() => big("1.5")).toThrow(TypeError);
    expect(() => big(2 ** 60)).toThrow(TypeError);
    expect(() => big(null)).toThrow(TypeError);
  });
});

describe("createDb", () => {
  it("refuses schema names that are not plain identifiers", () => {
    expect(() => createDb("postgres://x@localhost/x", { schema: "api; drop table x" })).toThrow(/invalid schema/);
  });
});

describe.skipIf(!url)("migrate", () => {
  let db: Db;
  let dir: string;

  beforeAll(async () => {
    const admin = createDb(url ?? "");
    await admin.query(`drop schema if exists ${SCHEMA} cascade`);
    await admin.end();
    db = createDb(url ?? "", { schema: SCHEMA });
    dir = await mkdtemp(join(tmpdir(), "payline-db-"));
  });
  afterAll(async () => {
    await db.query(`drop schema if exists ${SCHEMA} cascade`);
    await db.end();
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the schema, applies files in order once, and rolls back a failing file", async () => {
    await writeFile(join(dir, "001_a.sql"), "create table things (id int primary key);");
    await writeFile(join(dir, "002_b.sql"), "insert into things values (1);");
    expect(await migrate(db, { dir, lock: 1 })).toEqual(["001_a.sql", "002_b.sql"]);
    expect(await migrate(db, { dir, lock: 1 })).toEqual([]);

    const where = await db.query<{ schema: string }>("select table_schema as schema from information_schema.tables where table_name = 'things'");
    expect(where.rows.map((r) => r.schema)).toEqual([SCHEMA]);

    await writeFile(join(dir, "003_bad.sql"), "insert into things values (2); select * from missing_table;");
    await expect(migrate(db, { dir, lock: 1 })).rejects.toThrow("migration 003_bad.sql failed");
    const count = await db.query<{ n: string }>("select count(*) as n from things");
    expect(count.rows[0]?.n).toBe("1");
  });

  it("rolls back a transaction when the work throws", async () => {
    await expect(
      withTransaction(db, async (client) => {
        await client.query("insert into things values (9)");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const row = await db.query("select 1 from things where id = 9");
    expect(row.rowCount).toBe(0);
  });
});
