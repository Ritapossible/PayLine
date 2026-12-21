/**
 * Operator commands (docs/ANCHOR.md, "When something needs a person"):
 *
 *   pnpm -F @payline/anchor support:list
 *   pnpm -F @payline/anchor support:retry <po_... | pl_... | deposit operation id> [--refund]
 *
 * Needs only DATABASE_URL. The running worker picks the change up on its next tick.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "./config.js";
import { createDb } from "./db/index.js";
import { SupportError, needsAttention, retryLeg, retryPayout, retryStrayRefund } from "./support.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["DATABASE_URL"]?.trim();
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}
const [command, id, ...flags] = process.argv.slice(2);
const refund = flags.includes("--refund");
const db = createDb(url);
try {
  if (command === "list") {
    console.log(JSON.stringify(await needsAttention(db), null, 2));
  } else if (command === "retry" && id) {
    if (id.startsWith("po_")) {
      const { payout, retiredOps } = await retryPayout(db, id, { refund });
      console.log(`payout ${id} is ${payout.status} again${retiredOps ? `; retired ${retiredOps} failed transaction(s)` : ""}`);
    } else if (id.startsWith("pl_")) {
      const { leg, retiredOps } = await retryLeg(db, id, { refund });
      console.log(`payroll leg ${id} is ${leg.status} again${retiredOps ? `; retired ${retiredOps} failed transaction(s)` : ""}`);
    } else {
      const { retiredOps } = await retryStrayRefund(db, id);
      console.log(`deposit ${id} is back in the refund queue${retiredOps ? `; retired ${retiredOps} failed transaction(s)` : ""}`);
    }
  } else {
    console.error("usage: support:list | support:retry <po_... | pl_... | deposit operation id> [--refund]");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof SupportError ? error.message : error);
  process.exitCode = 1;
} finally {
  await db.end();
}
