/**
 * Checks the hosted deployment the way a person on call would, from public
 * data only (no keys): every service answers /health, the anchor has nothing
 * waiting for a person and its worker is moving, reserves cover what is owed,
 * the price oracle is fresh, and every hot account that pays fees still has
 * XLM to pay them. Exits 1 with the list of problems, so the scheduled
 * GitHub Actions run (monitor.yml) fails and GitHub emails the repo owner.
 *
 *   node scripts/monitor.ts            (Node 22.18+ runs TypeScript as is)
 *   MONITOR_DEPLOY=deploy/hosted.json MONITOR_API=https://api.payline.r3ta.xyz node scripts/monitor.ts
 */
import { readFileSync } from "node:fs";

const DEPLOY = process.env["MONITOR_DEPLOY"] ?? "deploy/hosted.json";
const API = process.env["MONITOR_API"] ?? "https://api.payline.r3ta.xyz";
const ANCHOR = process.env["MONITOR_ANCHOR"] ?? "https://anchor.payline.r3ta.xyz";
const MCP = process.env["MONITOR_MCP"] ?? "https://mcp.payline.r3ta.xyz";
const HORIZON = "https://horizon-testnet.stellar.org";

/**
 * Least XLM each hot account should hold, by its role in deploy/hosted.json.
 * Sized from December 2026 testnet rent: a wallet deploy up to 150 XLM, a
 * naira price up to ~130 XLM every 30 minutes, a receipt or refund a few XLM.
 */
const MIN_XLM: Record<string, number> = {
  passkeyRelayer: 2_000,
  rateFeed: 3_000,
  settler: 500,
  anchor: 200,
  treasury: 500,
  liveDemo: 50,
  relayer: 50,
};

interface Deploy {
  readonly network: string;
  readonly accounts: Record<string, string>;
}

const problems: string[] = [];
const lines: string[] = [];

async function json(url: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, body };
  } catch (error) {
    return { status: 0, body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

async function health(name: string, base: string): Promise<Record<string, unknown> | null> {
  const { status, body } = await json(`${base}/health`);
  const ok = status === 200 && body?.["ok"] === true;
  lines.push(`${ok ? "ok  " : "FAIL"} ${name} /health (${status})`);
  if (!ok) problems.push(`${name} /health answered ${status}`);
  return body;
}

async function xlmOf(account: string): Promise<number | null> {
  const { status, body } = await json(`${HORIZON}/accounts/${account}`);
  if (status !== 200 || !body) return null;
  const balances = body["balances"] as { asset_type: string; balance: string }[] | undefined;
  const native = balances?.find((b) => b.asset_type === "native");
  return native ? Number(native.balance) : null;
}

async function main(): Promise<void> {
  const deploy = JSON.parse(readFileSync(DEPLOY, "utf8")) as Deploy;
  if (deploy.network !== "testnet") throw new Error(`${DEPLOY} is not a testnet deployment`);

  await health("api", API);
  await health("mcp", MCP);
  const anchor = await health("anchor", ANCHOR);
  if (anchor) {
    const attention = (anchor["attention"] ?? {}) as Record<string, number>;
    for (const [name, count] of Object.entries(attention)) {
      // Retrying and refunds due are passing work the worker does on its own; everything else waits on a person.
      if (name.endsWith("_retrying") || name.endsWith("_due")) continue;
      if (count > 0) problems.push(`anchor: ${count} ${name.replaceAll("_", " ")}`);
    }
    const worker = (anchor["worker"] ?? {}) as Record<string, unknown>;
    if (worker["stale"] === true) problems.push("anchor: the worker has made no progress recently (stale)");
    lines.push(`     anchor attention: ${JSON.stringify(attention)}`);
  }

  const reserves = await json(`${API}/v1/reserves`);
  if (reserves.status !== 200 || !reserves.body) {
    problems.push(`reserves answered ${reserves.status}`);
  } else {
    const r = reserves.body;
    const oracle = (r["oracle"] ?? {}) as Record<string, unknown>;
    lines.push(`     reserves: held ${String(r["held_usdc"])} USDC, owed ${String(r["owed_usdc"])}, covered ${String(r["covered"])}, oracle ${String(oracle["available"])}`);
    if (r["covered"] !== true) problems.push("reserves: the anchor holds less USDC than it owes");
    if (oracle["available"] !== true) problems.push("oracle: no fresh naira price; the registry refuses receipts until one is published");
  }

  for (const [role, min] of Object.entries(MIN_XLM)) {
    const account = deploy.accounts[role];
    if (!account) continue;
    const xlm = await xlmOf(account);
    const low = xlm === null || xlm < min;
    lines.push(`${low ? "LOW " : "ok  "} ${role.padEnd(15)} ${account.slice(0, 8)}… ${xlm === null ? "unreadable" : `${xlm.toFixed(0)} XLM`} (min ${min})`);
    if (low) problems.push(`${role} (${account}) holds ${xlm === null ? "an unreadable amount of" : xlm.toFixed(0)} XLM, below ${min}: top it up with testnet XLM`);
  }

  console.log(lines.join("\n"));
  if (problems.length) {
    console.error(`\n${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
    process.exitCode = 1;
  } else {
    console.log("\nAll checks passed.");
  }
}

await main();
