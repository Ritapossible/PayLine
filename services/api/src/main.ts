/**
 * The Payline API: sign-in (Privy or Stellar), organizations, API keys, banks,
 * quotes, payouts, x402, webhooks and payroll. The HTTP side can run in many copies; one
 * worker at a time (Postgres advisory lock) reads open payouts from the anchor
 * and delivers webhooks.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadEnvFile, readConfig } from "./config.js";
import { LOCK_WORKER, migrate } from "./db.js";
import { createRuntime } from "./runtime.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const runtime = await createRuntime(config);
const applied = await migrate(runtime.db);
if (applied.length) log(`applied migrations: ${applied.join(", ")}`);

const app = runtime.http(true);
await app.listen({ port: config.port, host: "0.0.0.0" });
log(`API on ${config.baseUrl} (sign-in: Stellar${config.privyAppId ? " and Privy" : "; Privy off until PRIVY_APP_ID is set"}; anchor ${config.anchorUrl}; CCTP funding ${config.cctp ? "on" : "off until CCTP_RELAYER_SECRET is set"})`);

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());

const lock = await runtime.db.connect();
await lock.query("select pg_advisory_lock($1)", [LOCK_WORKER]);
log("payout sync, payroll sync and webhook worker running");
while (!controller.signal.aborted) {
  try {
    await runtime.payouts.syncDue();
  } catch (error) {
    log(`sync failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await runtime.payroll.syncDue();
  } catch (error) {
    log(`payroll sync failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (runtime.funding) {
    try {
      await runtime.funding.syncDue();
    } catch (error) {
      log(`funding sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try {
    await runtime.webhooks.deliverDue();
  } catch (error) {
    log(`webhook delivery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await sleep(config.syncIntervalMs, undefined, { signal: controller.signal }).catch(() => undefined);
}

log("shutting down");
await lock.query("select pg_advisory_unlock($1)", [LOCK_WORKER]).catch(() => undefined);
lock.release();
await app.close();
await runtime.db.end();
