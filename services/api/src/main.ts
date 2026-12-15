/** The Payline API: accounts, sign-in (Privy or Stellar) and API keys. */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile, readConfig } from "./config.js";
import { migrate } from "./db.js";
import { createRuntime } from "./runtime.js";

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const runtime = createRuntime(config);
const applied = await migrate(runtime.db);
if (applied.length) log(`applied migrations: ${applied.join(", ")}`);

const app = runtime.http(true);
await app.listen({ port: config.port, host: "0.0.0.0" });
log(`API on ${config.baseUrl} (sign-in: Stellar${config.privyAppId ? " and Privy" : "; Privy off until PRIVY_APP_ID is set"})`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app
      .close()
      .then(() => runtime.db.end())
      .finally(() => process.exit(0));
  });
}
