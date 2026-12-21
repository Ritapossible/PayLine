/**
 * The sandbox anchor: the HTTP server (SEP-10, SEP-38, payouts) and the worker
 * that watches the anchor account for deposits and moves payouts through
 * settle, bank payout and refunds. The HTTP side can run in many copies; only
 * one worker acts at a time (a Postgres advisory lock, leader.ts). Standbys
 * poll for the lock; a leader that loses it exits so the host restarts it.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadEnvFile, readConfig } from "./config.js";
import { LOCK_WORKER, migrate } from "./db/index.js";
import { initDepositCursor, pollDeposits } from "./deposits.js";
import { healthReport } from "./health.js";
import { WorkerLock } from "./leader.js";
import { Retention } from "./retention.js";
import { createRuntime } from "./runtime.js";
import { WorkerHealth, runTick, startWatchdog, type Stage } from "./worker.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const runtime = await createRuntime(config, log);
const applied = await migrate(runtime.db);
if (applied.length) log(`applied migrations: ${applied.join(", ")}`);

// Before serving: no payout may exist before the deposit watcher knows where to start.
const anchorAccount = config.anchor.publicKey();
const cursorName = `deposits:${anchorAccount}`;
await initDepositCursor({ db: runtime.db, horizon: runtime.horizon, anchorAccount, cursorName });

const health = new WorkerHealth();
const app = runtime.http(true, () => healthReport({ db: runtime.db, worker: health, staleAfterMs: config.workerStaleMs, cursorName }));
await app.listen({ port: config.port, host: "0.0.0.0" });
log(`HTTP on ${config.baseUrl} (SEP-10 /auth, SEP-38 /sep38, /payouts, /bank-accounts, /payroll)`);

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
const pause = () => sleep(config.pollIntervalMs, undefined, { signal: controller.signal }).catch(() => undefined);

const lock = new WorkerLock(runtime.db, LOCK_WORKER, log);
health.role = "standby";
log("standing by for the worker lock");
while (!controller.signal.aborted) {
  try {
    if (await lock.tryAcquire()) break;
  } catch (error) {
    log(`worker lock: ${error instanceof Error ? error.message : String(error)}`);
  }
  await pause();
}

let exitCode = 0;
if (!controller.signal.aborted) {
  health.role = "leader";
  health.leaderSince = new Date();
  log(`anchor worker running (anchor ${anchorAccount}, bank rail ${runtime.rail.provider}${runtime.rail.canQueryStatus ? " with status checks" : ", public sandbox"})`);

  const retention = new Retention(runtime.db, config.retentionDays, log);
  const stages: Stage[] = [
    { name: "deposits", run: () => pollDeposits({ db: runtime.db, horizon: runtime.horizon, anchorAccount, usdcIssuer: config.usdcIssuer, cursorName, log }) },
    ...(runtime.ratePublisher ? [{ name: "rate_feed", run: () => runtime.ratePublisher?.tick() ?? Promise.resolve() }] : []),
    { name: "open_withdrawals", run: () => runtime.sepTransactions.quoteOpenDeposits() },
    { name: "settler", run: () => runtime.settler.tick() },
    { name: "payroll", run: () => runtime.payroll.tick() },
    ...(runtime.bankProofs ? [{ name: "bank_proofs", run: () => runtime.bankProofs?.tick() ?? Promise.resolve() }] : []),
    { name: "retention", run: () => retention.tick() },
  ];

  // A stuck stage never ends its tick, so staleness is watched from a timer of its own.
  const stopWatchdog = startWatchdog({ health, staleAfterMs: config.workerStaleMs, log, exit: (code) => process.exit(code) });
  controller.signal.addEventListener("abort", stopWatchdog, { once: true });
  while (!controller.signal.aborted) {
    // Another process may hold the lock the moment ours is gone: never act without it.
    if (!(await lock.verify())) {
      log(`stopping: lost the worker lock (${lock.lost ?? "unknown"}); the host restarts this process`);
      exitCode = 1;
      break;
    }
    await runTick(stages, health, log, () => lock.held);
    await pause();
  }
  stopWatchdog();
}

log("stopping");
health.role = "stopping";
await app.close().catch(() => undefined);
await lock.release();
await runtime.db.end().catch(() => undefined);
// zk-fetch can keep its attestor connection open after the last proof.
process.exit(exitCode);
