import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, LOCK_RELAYER, withAdvisoryLock, type Db } from "../src/db.js";
import { ApiError } from "../src/errors.js";
import { lazyInit } from "../src/runtime.js";
import { buildServer } from "../src/server.js";
import { runLoops, WorkerStatus } from "../src/worker.js";
import { X402Service } from "../src/x402.js";
import { url } from "./helpers.js";

describe("worker loops", () => {
  it("runs each loop on its own: a stuck or failing loop does not hold up the others", async () => {
    const status = new WorkerStatus();
    const stop = new AbortController();
    let fast = 0;
    let failing = 0;
    const logs: string[] = [];
    const done = runLoops(
      {
        // A webhook receiver that hangs for the whole test.
        slow: () => new Promise((r) => setTimeout(r, 400)),
        fast: async () => {
          fast++;
        },
        failing: async () => {
          failing++;
          throw new Error("anchor down");
        },
      },
      { intervalMs: 20, signal: stop.signal, status, log: (m) => logs.push(m) },
    );
    await new Promise((r) => setTimeout(r, 200));
    stop.abort();
    await done;
    expect(fast).toBeGreaterThan(4);
    expect(failing).toBeGreaterThan(4);
    const loops = status.snapshot().loops;
    expect(loops["slow"]?.passes).toBe(1);
    expect(loops["fast"]?.lastOkAt).toBeInstanceOf(Date);
    expect(loops["failing"]).toMatchObject({ lastOkAt: null, lastError: "anchor down" });
    expect(logs[0]).toBe("failing failed: anchor down");
  });
});

describe("lazyInit", () => {
  it("keeps a success, remembers a failure for a while, then tries again", async () => {
    let clock = 0;
    let calls = 0;
    let ok = false;
    const ready = lazyInit(
      async () => {
        calls++;
        if (!ok) throw new Error("facilitator unreachable");
      },
      10_000,
      () => clock,
    );
    await expect(ready()).rejects.toThrow("facilitator unreachable");
    await expect(ready()).rejects.toThrow("facilitator unreachable");
    expect(calls).toBe(1);
    clock = 10_001;
    ok = true;
    await ready();
    await ready();
    expect(calls).toBe(2);
  });

  it("makes x402 answer x402_unavailable until the facilitator is reached", async () => {
    const x402 = new X402Service({
      db: {} as Db,
      payouts: {} as never,
      server: {} as never,
      usdcContract: "C",
      limits: { perPaymentKobo: 1n, perDayKobo: 1n },
      accountRefSecret: "r".repeat(32),
      resourceUrl: "http://api.test/v1/x402/payouts",
      ready: () => Promise.reject(new Error("down")),
    });
    const error = await x402
      .handle({ amountKobo: 100n, bankCode: "058", accountNumber: "0123456789", reference: "r1", refundTo: Keypair.random().publicKey() }, undefined)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "x402_unavailable", status: 503 });
  });
});

describe.skipIf(!url)("GET /health", () => {
  let db: Db;
  beforeAll(() => {
    db = createDb(url ?? "");
  });
  afterAll(() => db.end());
  const server = (database: Db, worker?: WorkerStatus) =>
    buildServer({ db: database, auth: {} as never, sep10: {} as never, signingKey: "G", networkPassphrase: "x", baseUrl: "http://api.test", corsOrigins: [], ...(worker ? { worker } : {}) });

  it("checks the database and reports the worker's loops on the leader", async () => {
    const status = new WorkerStatus();
    status.setLeader(true, new Date("2026-12-21T10:00:00Z"));
    status.record("payout sync", { lastOkAt: new Date("2026-12-21T10:00:03Z"), passes: 1 });
    const app = server(db, status);
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      database: "up",
      worker: { leader: true, leader_since: "2026-12-21T10:00:00.000Z", loops: { "payout sync": { passes: 1, last_ok_at: "2026-12-21T10:00:03.000Z" } } },
    });
    await app.close();
  });

  it("answers 503 when the database does not answer", async () => {
    const down = createDb("postgres://payline@127.0.0.1:1/none", { connectTimeoutMs: 500, onError: () => undefined });
    const app = server(down);
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, database: "down", worker: null });
    await app.close();
    await down.end();
  });
});

describe.skipIf(!url)("withAdvisoryLock", () => {
  it("lets one copy of the API send from the relayer at a time, and frees the lock when the work fails", async () => {
    const a = createDb(url ?? "");
    const b = createDb(url ?? "");
    let inside = 0;
    let most = 0;
    const work = async () => {
      inside++;
      most = Math.max(most, inside);
      await new Promise((r) => setTimeout(r, 50));
      inside--;
    };
    await Promise.all([withAdvisoryLock(a, LOCK_RELAYER, work), withAdvisoryLock(b, LOCK_RELAYER, work), withAdvisoryLock(a, LOCK_RELAYER, work)]);
    expect(most).toBe(1);
    await expect(withAdvisoryLock(a, LOCK_RELAYER, () => Promise.reject(new Error("rpc down")))).rejects.toThrow("rpc down");
    await expect(withAdvisoryLock(b, LOCK_RELAYER, () => Promise.resolve("sent"), 1_000)).resolves.toBe("sent");
    await a.end();
    await b.end();
  });
});
