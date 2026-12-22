/**
 * Payline's naira price publisher, on its own: it reads USDC's naira price at
 * CoinGecko and Coinbase and, when the two agree, publishes their average to
 * the payline_rate_feed contract every RATE_FEED_INTERVAL_MS. It is kept apart
 * from the anchor (its own process, container, env file and key) so a break-in
 * on the anchor cannot also write the price the anchor's quotes are checked
 * against. See docs/ORACLE.md.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { read } from "@payline/stellar";
import { checkAgainstRegistry, loadEnvFile, readConfig, type RegistryView } from "./config.js";
import { RatePublisher } from "./publisher.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const TICK_MS = 60_000;

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
if (config.registryId) {
  const registry = (await read(config.publisher.publicKey(), config.registryId, "config")) as RegistryView;
  checkAgainstRegistry(config, registry);
  log(`registry ${config.registryId} reads this feed`);
} else {
  log("PAYLINE_CONTRACT_ID not set: skipped the check that the registry reads this feed");
}

const publisher = new RatePublisher({ ...config, log });
log(
  `naira feed publisher ${config.publisher.publicKey()} for ${config.contractId}: every ${config.intervalMs / 60_000} min, when CoinGecko and Coinbase are within ${config.maxSourceGapBps} bps`,
);

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
while (!controller.signal.aborted) {
  await publisher.tick();
  await sleep(TICK_MS, undefined, { signal: controller.signal }).catch(() => undefined);
}
log("stopping");
