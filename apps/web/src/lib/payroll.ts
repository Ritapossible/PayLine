import type { PayrollRun } from "./types";

/** Runs whose money moved: fully, or for some legs. Previews that expired or failed paid nobody. */
const PAID: ReadonlySet<PayrollRun["status"]> = new Set(["completed", "partial", "settling", "in_progress", "needs_support"]);

/**
 * Each payee's gross pay in the newest run that paid, exactly as the API
 * returned it (all 7 USDC decimals, no rounding), keyed by payee id. Null when
 * no run has paid yet. `runs` is newest first, as the API lists them.
 */
export function lastPaidAmounts(runs: readonly PayrollRun[]): Record<number, string> | null {
  const run = runs.find((r) => PAID.has(r.status));
  if (!run) return null;
  return Object.fromEntries(run.legs.map((l) => [l.payee_id, l.gross_usdc]));
}
