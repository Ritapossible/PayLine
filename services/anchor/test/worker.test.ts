import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnvFile } from "../src/config.js";
import { createDb, migrate, type Db } from "../src/db/index.js";
import { healthReport } from "../src/health.js";
import { WorkerLock } from "../src/leader.js";
import { WorkerHealth, runParts, runTick, startWatchdog } from "../src/worker.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];

describe("worker tick", () => {
  it("runs every stage even when one throws, and records each outcome", async () => {
    const ran: string[] = [];
    const health = new WorkerHealth();
    const logs: string[] = [];
    const failed = await runTick(
      [
        { name: "deposits", run: () => Promise.reject(new Error("out of range for type bigint")) },
        { name: "settler", run: async () => void ran.push("settler") },
        { name: "payroll", run: async () => void ran.push("payroll") },
      ],
      health,
      (m) => logs.push(m),
    );
    expect(failed).toEqual(["deposits"]);
    expect(ran).toEqual(["settler", "payroll"]);
    const stages = health.stages();
    expect(stages["deposits"]).toMatchObject({ lastOkAt: null, consecutiveErrors: 1, lastError: "Error: out of range for type bigint" });
    expect(stages["settler"]?.lastOkAt).toBeInstanceOf(Date);
    expect(health.lastTickAt).toBeInstanceOf(Date);
    expect(logs.join("\n")).toMatch(/stage deposits failed/);
  });

  it("stops between stages once leadership is lost", async () => {
    const ran: string[] = [];
    let leader = true;
    await runTick(
      [
        { name: "a", run: async () => { ran.push("a"); leader = false; } },
        { name: "b", run: async () => void ran.push("b") },
      ],
      new WorkerHealth(),
      () => undefined,
      () => leader,
    );
    expect(ran).toEqual(["a"]);
  });

  it("counts only stages that finished without an error as progress", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const health = new WorkerHealth(() => now);
    health.role = "leader";
    health.leaderSince = now;
    await runTick([{ name: "deposits", run: () => Promise.resolve() }], health, () => undefined);
    const progress = health.lastProgressAt;
    now = new Date(now.getTime() + 5_000);
    await runTick([{ name: "deposits", run: () => Promise.reject(new Error("Horizon down")) }], health, () => undefined);
    expect(health.lastProgressAt).toEqual(progress);
    expect(health.stalledForMs()).toBe(5_000);
    health.role = "standby";
    expect(health.stalledForMs()).toBeNull();
  });

  it("exits the process once the leader has made no progress for the stale time, even while a stage hangs", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T10:00:00Z") });
    try {
      const health = new WorkerHealth();
      health.role = "leader";
      health.leaderSince = new Date();
      const exits: number[] = [];
      const logs: string[] = [];
      const stop = startWatchdog({ health, staleAfterMs: 60_000, everyMs: 1_000, log: (m) => logs.push(m), exit: (code) => exits.push(code) });
      // A stage that never returns: the tick never ends, the watchdog still fires.
      void runTick([{ name: "settler", run: () => new Promise(() => undefined) }], health, () => undefined);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(exits).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(exits).toEqual([1]);
      expect(logs.join("\n")).toMatch(/no progress for 6\ds.*exiting so the host restarts it/);
      // It exits once, not on every look.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(exits).toEqual([1]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a worker that keeps making progress, and a standby, alone", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-21T10:00:00Z") });
    try {
      const health = new WorkerHealth();
      const exits: number[] = [];
      const stop = startWatchdog({ health, staleAfterMs: 60_000, everyMs: 1_000, log: () => undefined, exit: (code) => exits.push(code) });
      health.role = "standby";
      await vi.advanceTimersByTimeAsync(120_000);
      health.role = "leader";
      health.leaderSince = new Date();
      for (let i = 0; i < 5; i++) {
        await runTick([{ name: "deposits", run: () => Promise.resolve() }], health, () => undefined);
        await vi.advanceTimersByTimeAsync(50_000);
      }
      expect(exits).toEqual([]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs every part of a stage, then reports each failure", async () => {
    const ran: string[] = [];
    await expect(
      runParts("settler", [
        ["stray refunds", () => Promise.reject(new Error("refund queue down"))],
        ["funded", async () => void ran.push("funded")],
      ]),
    ).rejects.toThrow("settler: stray refunds: refund queue down");
    expect(ran).toEqual(["funded"]);
  });
});

describe.skipIf(!url)("worker lock and /health", () => {
  let db: Db;
  const KEY = 0x70_6c_6e_7f;

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    await db.query("truncate deposits, deposit_failures, payouts, quotes, cursors restart identity cascade");
  });

  it("lets one process lead; a standby polls without blocking and takes over once the lock is free", async () => {
    const a = new WorkerLock(db, KEY);
    const b = new WorkerLock(db, KEY);
    expect(await a.tryAcquire()).toBe(true);
    expect(await a.verify()).toBe(true);
    expect(await b.tryAcquire()).toBe(false);
    await a.release();
    expect(await b.tryAcquire()).toBe(true);
    await b.release();
  });

  it("notices a dropped lock connection instead of crashing, and stops leading", async () => {
    const logs: string[] = [];
    const a = new WorkerLock(db, KEY, (m) => logs.push(m));
    expect(await a.tryAcquire()).toBe(true);
    // Kill the lock connection from outside, as a Postgres restart or a network drop would.
    await db.query(
      `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted and objsubid = 1
         and ((classid::bigint << 32) | objid::bigint) = $1`,
      [KEY],
    );
    expect(await a.verify()).toBe(false);
    expect(a.held).toBe(false);
    expect(a.lost).toBeDefined();
    await a.release();
    // The lock went with the connection: a standby can lead now.
    const b = new WorkerLock(db, KEY);
    expect(await b.tryAcquire()).toBe(true);
    await b.release();
  });

  it("reports a stuck leader as 503 and a standby as healthy, with what needs a person", async () => {
    let now = new Date("2026-12-21T10:00:00Z");
    const health = new WorkerHealth(() => now);
    const report = () => healthReport({ db, worker: health, staleAfterMs: 60_000, cursorName: "deposits:x" });

    health.role = "standby";
    expect(await report()).toMatchObject({ status: 200, body: { ok: true, worker: { role: "standby" } } });

    health.role = "leader";
    health.leaderSince = now;
    await runTick([{ name: "deposits", run: () => Promise.resolve() }], health, () => undefined);
    await db.query("insert into cursors (name, paging_token, updated_at) values ('deposits:x', '1', $1)", [new Date(now.getTime() - 30_000)]);
    const ok = await report();
    expect(ok).toMatchObject({ status: 200, body: { ok: true, worker: { role: "leader", stale: false, deposit_cursor_age_seconds: 30 } } });
    expect(ok.body["attention"]).toMatchObject({ payouts_needs_support: 0, payouts_retrying: 0, deposits_refund_due: 0, deposits_refund_failed: 0, deposits_quarantined: 0 });

    now = new Date(now.getTime() + 61_000);
    expect(await report()).toMatchObject({ status: 503, body: { ok: false, worker: { stale: true } } });
  });
});
