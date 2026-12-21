import { BankRailError } from "@payline/bank-rail";
import { ChainBusy, ChainRejected, isTransportError } from "./chain.js";

/**
 * What the worker does when one step of a payout or payroll leg throws:
 * - retry: passing trouble (RPC, Horizon or the bank unreachable or busy, or a
 *   transfer whose outcome must be looked up). The step is tried again after
 *   a growing delay, for as long as it takes; /health counts the ones waiting.
 * - count: the network refused a transaction before it landed (nothing moved),
 *   which a rebuilt one may get past. After MAX_REFUSED_ATTEMPTS it stops.
 * - stop: anything else (a transaction that landed and failed, a contract
 *   refusal, a mismatch). The payout goes to needs_support for a person.
 */
export type StepOutcome = "retry" | "count" | "stop";

export const MAX_REFUSED_ATTEMPTS = 5;

export function classifyStepError(error: unknown): StepOutcome {
  if (error instanceof ChainBusy) return "retry";
  if (error instanceof ChainRejected) return "count";
  if (error instanceof BankRailError) {
    // A transfer whose answer was lost (or that the bank calls a duplicate) is looked up, never resent.
    if (error.retryable || error.code === "outcome_unknown" || error.code === "duplicate_reference") return "retry";
    return "stop";
  }
  if (isTransportError(error)) return "retry";
  return "stop";
}
