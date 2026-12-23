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

const RPC = "https://soroban-testnet.stellar.org";
/** Warn when a contract instance has under 2 days left: the anchor renews it below 3. */
const MIN_INSTANCE_DAYS = 2;

/** The 32-byte id inside a C... address (base32: version byte, 32 bytes, 2-byte checksum). */
function contractIdBytes(strkey: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of strkey) {
    value = (value << 5) | alphabet.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out.slice(1, 33));
}

/** LedgerKey::ContractData(contract, LedgerKeyContractInstance, Persistent) as base64 XDR. */
function instanceKeyXdr(contract: string): string {
  const int = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
  return Buffer.concat([int(6), int(1), contractIdBytes(contract), int(20), int(1)]).toString("base64");
}

/** Days until a contract's instance (and so the contract) is archived, or null if it can't be read or is gone. */
async function instanceDaysLeft(contract: string): Promise<number | null> {
  try {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLedgerEntries", params: { keys: [instanceKeyXdr(contract)] } }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json()) as { result?: { latestLedger: number; entries?: { liveUntilLedgerSeq?: number }[] } };
    const entry = body.result?.entries?.[0];
    if (!body.result || !entry?.liveUntilLedgerSeq) return null;
    return ((entry.liveUntilLedgerSeq - body.result.latestLedger) * 5) / 86_400;
  } catch {
    return null;
  }
}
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

/** A classic account's balance of Circle's test USDC, or null if it can't be read or has no trustline. */
async function usdcOf(account: string): Promise<number | null> {
  const { status, body } = await json(`${HORIZON}/accounts/${account}`);
  if (status !== 200 || !body) return null;
  const balances = body["balances"] as { asset_code?: string; balance: string }[] | undefined;
  const usdc = balances?.find((b) => b.asset_code === "USDC");
  return usdc ? Number(usdc.balance) : null;
}

async function main(): Promise<void> {
  const deploy = JSON.parse(readFileSync(DEPLOY, "utf8")) as Deploy;
  if (deploy.network !== "testnet") throw new Error(`${DEPLOY} is not a testnet deployment`);

  const api = await health("api", API);
  // x402: PayLine's own facilitator pays each agent payment's network fee, so it needs XLM. The public one
  // refuses payments costing more than 50,000 stroops, which while testnet rent is high is every payment.
  const facilitator = api?.["x402_facilitator"] as { kind?: string; account?: string; url?: string } | undefined;
  if (facilitator?.kind === "payline" && facilitator.account) {
    const xlm = await xlmOf(facilitator.account);
    const low = xlm === null || xlm < 50;
    lines.push(`${low ? "LOW " : "ok  "} ${"x402Facilitator".padEnd(15)} ${facilitator.account.slice(0, 8)}… ${xlm === null ? "unreadable" : `${xlm.toFixed(0)} XLM`} (min 50)`);
    if (low) problems.push(`the x402 facilitator (${facilitator.account}) holds too little XLM to pay agents' fees: top it up with testnet XLM`);
  } else if (facilitator?.kind === "remote") {
    problems.push(`x402 settles at ${facilitator.url ?? "a remote facilitator"}, which refuses payments above 50,000 stroops; set X402_FACILITATOR_SECRET (DEPLOY.md, "x402 facilitator")`);
  } else {
    lines.push("     x402 facilitator: not reported by this API version");
  }
  // The in-app faucet sends test USDC to passkey wallets; when it runs dry the button says so, so it is a warning, not an outage.
  const faucet = api?.["faucet"];
  if (typeof faucet === "string") {
    const [usdc, xlm] = await Promise.all([usdcOf(faucet), xlmOf(faucet)]);
    const low = usdc === null || usdc < 100 || xlm === null || xlm < 20;
    lines.push(`${low ? "LOW " : "ok  "} ${"faucet".padEnd(15)} ${faucet.slice(0, 8)}… ${usdc === null ? "USDC unreadable" : `${usdc.toFixed(0)} USDC`}, ${xlm === null ? "XLM unreadable" : `${xlm.toFixed(0)} XLM`} (min 100 USDC, 20 XLM)`);
    if (low) problems.push(`the test USDC faucet (${faucet}) is running low: send it test USDC from faucet.circle.com and testnet XLM from friendbot`);
  }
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

  // The demo payroll pays real testnet USDC from the hosted treasury; when it can't cover a run, "Run the demo payroll" fails.
  const demo = (await json(`${API}/v1/demo/payroll`)).body;
  if (demo && typeof demo["usdc_balance"] === "string") {
    const balance = Number(demo["usdc_balance"]);
    const perRun = Number(demo["gross_usdc_per_payee"]) * Number(demo["ready_payees"] ?? 0) * 1.01;
    const runs = perRun > 0 ? Math.floor(balance / perRun) : 0;
    const days = runs / Math.max(1, Number(demo["max_runs_per_day"] ?? 1));
    const low = days < 3;
    lines.push(`${low ? "LOW " : "ok  "} ${"demoTreasury".padEnd(15)} ${String(demo["treasury"]).slice(0, 8)}… ${balance.toFixed(2)} USDC, about ${runs} runs (${days.toFixed(1)} days at the daily cap)`);
    if (low) problems.push(`the demo payroll treasury (${String(demo["treasury"])}) has USDC for about ${days.toFixed(1)} days of demo runs: top it up with test USDC`);
  }

  for (const [role, min] of Object.entries(MIN_XLM)) {
    const account = deploy.accounts[role];
    if (!account) continue;
    const xlm = await xlmOf(account);
    const low = xlm === null || xlm < min;
    lines.push(`${low ? "LOW " : "ok  "} ${role.padEnd(15)} ${account.slice(0, 8)}… ${xlm === null ? "unreadable" : `${xlm.toFixed(0)} XLM`} (min ${min})`);
    if (low) problems.push(`${role} (${account}) holds ${xlm === null ? "an unreadable amount of" : xlm.toFixed(0)} XLM, below ${min}: top it up with testnet XLM`);
  }

  for (const [name, entry] of Object.entries(deploy as unknown as Record<string, { contractId?: string }>)) {
    const contract = entry && typeof entry === "object" ? entry.contractId : undefined;
    if (!contract) continue;
    const days = await instanceDaysLeft(contract);
    const low = days === null || days < MIN_INSTANCE_DAYS;
    lines.push(`${low ? "LOW " : "ok  "} ${name.padEnd(15)} ${contract.slice(0, 8)}… ${days === null ? "archived or unreadable" : `${days.toFixed(1)} days of storage left`}`);
    if (low) problems.push(`${name} contract ${contract} ${days === null ? "is archived or unreadable" : `has ${days.toFixed(1)} days before it is archived`}: check the anchor's storage_renewal stage`);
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
