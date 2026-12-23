import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { big, createDb, Leadership, migrate, withTransaction, type Db } from "../src/index.js";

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

  it("gives up on a database that does not answer instead of hanging, and an idle connection error does not crash", async () => {
    const errors: Error[] = [];
    // 10.255.255.1 is not routable: the connection attempt hangs until the timeout.
    const db = createDb("postgres://x@10.255.255.1:5432/x", { connectTimeoutMs: 300, onError: (e) => errors.push(e) });
    const started = Date.now();
    await expect(db.query("select 1")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
    db.emit("error", new Error("connection terminated"), undefined as never);
    expect(errors.map((e) => e.message)).toEqual(["connection terminated"]);
    await db.end();
  });
});

describe.skipIf(!url)("timeouts", () => {
  it("cancels a statement that runs past statement_timeout", async () => {
    const db = createDb(url ?? "", { statementTimeoutMs: 200 });
    await expect(db.query("select pg_sleep(2)")).rejects.toThrow(/statement timeout/);
    await db.end();
  });
});

describe.skipIf(!url)("Leadership", () => {
  const KEY = 0x70_6c_61_ff_01n;

  it("lets one process lead, notices a lost connection, and hands over to a standby", async () => {
    const a = createDb(url ?? "", { onError: () => undefined });
    const b = createDb(url ?? "", { onError: () => undefined });
    const leader = await Leadership.tryAcquire(a, KEY);
    expect(leader).not.toBeNull();
    expect(await leader?.held()).toBe(true);
    // Every worker loop asks at once: one query on the lock's connection, the same answer for all.
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarning);
    expect(await Promise.all([1, 2, 3, 4].map(() => leader?.held()))).toEqual([true, true, true, true]);
    await new Promise((resolve) => setImmediate(resolve));
    process.off("warning", onWarning);
    expect(warnings.filter((m) => m.includes("already executing a query"))).toEqual([]);
    expect(await Leadership.tryAcquire(b, KEY)).toBeNull();

    // The standby polls; it gives up cleanly when told to stop.
    const stop = new AbortController();
    const waiting = Leadership.acquire(b, KEY, { pollMs: 50, signal: stop.signal });
    await new Promise((r) => setTimeout(r, 120));
    stop.abort();
    expect(await waiting).toBeNull();

    // The leader's connection dies (a Postgres restart, a network drop): the lock is gone with it.
    const pid = await a.query<{ pid: number }>(
      "select pid from pg_locks where locktype = 'advisory' and objid = $1::bigint::oid and classid = $2::bigint::oid and granted",
      [(KEY & 0xffffffffn).toString(), (KEY >> 32n).toString()],
    );
    await b.query("select pg_terminate_backend($1)", [pid.rows[0]?.pid]);
    await new Promise((r) => setTimeout(r, 100));
    expect(await leader?.held()).toBe(false);

    const next = await Leadership.acquire(b, KEY, { pollMs: 50 });
    expect(await next?.held()).toBe(true);
    await leader?.release();
    await next?.release();
    expect(await next?.held()).toBe(false);
    // Released, so the lock is free again.
    const again = await Leadership.tryAcquire(a, KEY);
    expect(again).not.toBeNull();
    await again?.release();
    await a.end();
    await b.end();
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
