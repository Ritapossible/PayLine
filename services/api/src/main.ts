/**
 * The Payline API: sign-in (Privy or Stellar), organizations, API keys, banks,
 * quotes, payouts, x402, webhooks and payroll. The HTTP side can run in many
 * copies; one worker at a time (a Postgres advisory lock on a connection of its
 * own) reads open payouts from the anchor, follows payroll and funding, and
 * delivers webhooks. Each of those is its own loop, so one slow dependency
 * cannot hold up the others.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Leadership } from "@payline/db";
import { loadEnvFile, readConfig } from "./config.js";
import { LOCK_WORKER, migrate } from "./db.js";
import { createRuntime } from "./runtime.js";
import { runLoops, startLoopWatchdog, WorkerStatus } from "./worker.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const status = new WorkerStatus();
const runtime = await createRuntime(config, { worker: status, log });
// An older payline_registry would refuse every payroll run this version builds: stop here and say so.
await runtime.checkRegistry();
const applied = await migrate(runtime.db);
if (applied.length) log(`applied migrations: ${applied.join(", ")}`);

const app = runtime.http(true);
await app.listen({ port: config.port, host: "0.0.0.0" });
log(`API on ${config.baseUrl} (sign-in: Stellar${config.privyAppId ? " and Privy" : "; Privy off until PRIVY_APP_ID is set"}; anchor ${config.anchorUrl}; CCTP funding ${config.cctp ? "on" : "off until CCTP_RELAYER_SECRET is set"})`);

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
// A pass stuck on a dependency must not keep a stopping process alive for ever.
controller.signal.addEventListener("abort", () => setTimeout(() => process.exit(process.exitCode ?? 0), 30_000).unref(), { once: true });

// Standbys poll for the lock instead of blocking on it, so SIGTERM still stops them at once.
const leadership = await Leadership.acquire(runtime.db, LOCK_WORKER, {
  signal: controller.signal,
  pollMs: Math.max(config.syncIntervalMs, 5_000),
  onError: (error) => log(`worker lock: ${error instanceof Error ? error.message : String(error)}; retrying`),
});

if (leadership) {
  status.setLeader(true);
  log("worker running: payout sync, payroll sync, funding sync and webhook delivery, each in its own loop");
  const loops: Record<string, () => Promise<unknown>> = {
    "payout sync": () => runtime.payouts.syncDue(),
    "payroll sync": () => runtime.payroll.syncDue(),
    "webhook delivery": () => runtime.webhooks.deliverDue(),
  };
  const funding = runtime.funding;
  if (funding) loops["funding sync"] = () => funding.syncDue();
  // The lock lives as long as its connection. If that connection drops, another
  // copy may take over at once, so every loop checks it before each pass, and on
  // loss this process stops and exits for the host to restart it.
  const stillLeader = async (): Promise<boolean> => {
    if (await leadership.held()) return true;
    if (!controller.signal.aborted) {
      log(`worker lock lost (${leadership.lostReason?.message ?? "no longer held"}); stopping so the host restarts this process`);
      status.setLeader(false);
      process.exitCode = 1;
      controller.abort();
    }
    return false;
  };
  // A pass hung on a call with no timeout never ends; a timer of its own notices.
  const stopWatchdog = startLoopWatchdog({ status, staleAfterMs: config.workerStaleMs, log, exit: (code) => process.exit(code) });
  await runLoops(loops, { intervalMs: config.syncIntervalMs, signal: controller.signal, status, log, stillLeader });
  stopWatchdog();
  await leadership.release();
  status.setLeader(false);
}

log("shutting down");
await app.close();
await runtime.db.end();
process.exit(process.exitCode ?? 0);
