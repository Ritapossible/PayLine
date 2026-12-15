/**
 * The sandbox anchor's worker: watches the anchor account for deposits and
 * moves payouts through settle, bank payout and refunds. One worker at a time
 * holds a Postgres advisory lock; a second copy waits instead of double-acting.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadEnvFile, readConfig } from "./config.js";
import { LOCK_WORKER, migrate } from "./db/index.js";
import { pollDeposits } from "./deposits.js";
import { createRuntime } from "./runtime.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const runtime = await createRuntime(config, log);
const applied = await migrate(runtime.db);
if (applied.length) log(`applied migrations: ${applied.join(", ")}`);

const lock = await runtime.db.connect();
log("waiting for the worker lock");
await lock.query("select pg_advisory_lock($1)", [LOCK_WORKER]);
log(`anchor worker running (anchor ${config.anchor.publicKey()}, bank rail ${runtime.rail.provider}${runtime.rail.canQueryStatus ? " with status checks" : ", public sandbox"})`);

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());

while (!controller.signal.aborted) {
  try {
    await pollDeposits({ db: runtime.db, horizon: runtime.horizon, anchorAccount: config.anchor.publicKey(), usdcIssuer: config.usdcIssuer, log });
    await runtime.settler.tick();
  } catch (error) {
    log(`tick failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await sleep(config.pollIntervalMs, undefined, { signal: controller.signal }).catch(() => undefined);
}

log("stopping");
await lock.query("select pg_advisory_unlock($1)", [LOCK_WORKER]).catch(() => undefined);
lock.release();
await runtime.db.end();
