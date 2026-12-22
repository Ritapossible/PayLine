// The hosted demo payroll: anyone can run it from the website, no sign-in.
// What it pays, to whom and how often is fixed by the server (demo-payroll.ts).
// Answers carry no names or bank details: only amounts, statuses and the
// Stellar transactions anyone can look up.
import type { FastifyInstance } from "fastify";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits } from "@payline/shared";
import type { DemoPayrollService } from "./demo-payroll.js";
import type { PayrollRun } from "./payroll.js";
import type { RateLimiter } from "./rate-limit.js";

export interface DemoRoutesOptions {
  readonly demo: DemoPayrollService;
  readonly limiter: RateLimiter;
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const explorer = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

export function demoRunBody(run: PayrollRun) {
  return {
    id: run.id,
    run_id: run.runId.toString(),
    status: run.status,
    reference_rate: formatUnits(run.referenceRate, 7, 7),
    totals: {
      gross_usdc: usdc(run.grossUsdc),
      fee_usdc: usdc(run.feeUsdc),
      total_usdc: usdc(run.totalUsdc),
      naira_leg_usdc: usdc(run.nairaUsdc),
      usdc_leg_usdc: usdc(run.usdcUsdc),
      amount_ngn: formatUnits(run.ngnOut, NGN_DECIMALS, NGN_DECIMALS),
    },
    legs: run.legs.map((l) => ({ payee_id: l.payeeId, status: l.status, naira_bps: l.nairaBps, gross_usdc: usdc(l.grossUsdc) })),
    transactions: run.transactions.map((t) => ({ status: t.status, hash: t.hash, url: t.status === "succeeded" ? explorer(t.hash) : null })),
    created_at: run.createdAt.toISOString(),
  };
}

export function registerDemoRoutes(app: FastifyInstance, o: DemoRoutesOptions): void {
  app.get("/v1/demo/payroll", async (request) => {
    await o.limiter.hitIp("read", request.ip);
    const s = await o.demo.status();
    return {
      treasury: s.treasury,
      treasury_url: `https://stellar.expert/explorer/testnet/account/${s.treasury}`,
      usdc_balance: usdc(s.usdcBalance),
      gross_usdc_per_payee: usdc(s.grossUsdc),
      ready_payees: s.readyPayees,
      runs_today: s.runsToday,
      max_runs_per_day: s.maxRunsPerDay,
      next_run_at: s.nextRunAt?.toISOString() ?? null,
    };
  });

  app.post("/v1/demo/payroll", async (request, reply) => {
    await o.limiter.hitIp("demo_payroll", request.ip);
    return reply.status(201).send(demoRunBody(await o.demo.run()));
  });
}
