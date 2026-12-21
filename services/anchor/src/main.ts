/**
 * The sandbox anchor: the HTTP server (SEP-10, SEP-38, payouts) and the worker
 * that watches the anchor account for deposits and moves payouts through
 * settle, bank payout and refunds. The HTTP side can run in many copies; only
 * one worker acts at a time (Postgres advisory lock), others wait.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadEnvFile, readConfig } from "./config.js";
import { LOCK_WORKER, migrate } from "./db/index.js";
import { initDepositCursor, pollDeposits } from "./deposits.js";
import { createRuntime } from "./runtime.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const runtime = await createRuntime(config, log);
const applied = await migrate(runtime.db);
if (applied.length) log(`applied migrations: ${applied.join(", ")}`);

// Before serving: no payout may exist before the deposit watcher knows where to start.
await initDepositCursor({ db: runtime.db, horizon: runtime.horizon, anchorAccount: config.anchor.publicKey() });

const app = runtime.http(true);
await app.listen({ port: config.port, host: "0.0.0.0" });
log(`HTTP on ${config.baseUrl} (SEP-10 /auth, SEP-38 /sep38, /payouts, /bank-accounts, /payroll)`);

const lock = await runtime.db.connect();
log("waiting for the worker lock");
await lock.query("select pg_advisory_lock($1)", [LOCK_WORKER]);
log(`anchor worker running (anchor ${config.anchor.publicKey()}, bank rail ${runtime.rail.provider}${runtime.rail.canQueryStatus ? " with status checks" : ", public sandbox"})`);

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());

while (!controller.signal.aborted) {
  try {
    await pollDeposits({ db: runtime.db, horizon: runtime.horizon, anchorAccount: config.anchor.publicKey(), usdcIssuer: config.usdcIssuer, log });
    await runtime.ratePublisher?.tick();
    await runtime.sepTransactions.quoteOpenDeposits();
    await runtime.settler.tick();
    await runtime.payroll.tick();
    await runtime.bankProofs?.tick();
  } catch (error) {
    log(`tick failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await sleep(config.pollIntervalMs, undefined, { signal: controller.signal }).catch(() => undefined);
}

log("stopping");
await app.close();
await lock.query("select pg_advisory_unlock($1)", [LOCK_WORKER]).catch(() => undefined);
lock.release();
await runtime.db.end();
// zk-fetch can keep its attestor connection open after the last proof.
process.exit(0);
