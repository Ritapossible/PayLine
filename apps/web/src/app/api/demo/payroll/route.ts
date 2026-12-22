import { forwardDemoPayroll } from "@/lib/demo-payroll";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** GET /api/demo/payroll: the hosted demo payroll's treasury, balance and next allowed run. */
export function GET(): Promise<Response> {
  return forwardDemoPayroll("GET", process.env);
}

/** POST /api/demo/payroll: runs it. The API fixes who is paid, how much and how often. */
export function POST(): Promise<Response> {
  return forwardDemoPayroll("POST", process.env);
}
