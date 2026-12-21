/**
 * The live agent-cap check on /judge: asks the hosted PayLine API for an x402
 * payout of ₦50,000.01, one kobo over the per-payment cap. The API refuses it
 * in code before any quote exists, so nothing is quoted, paid or recorded.
 */
import { API_AGENT_CAP_NGN } from "../live-demo/config";
import { REGISTRY } from "./evidence";

export const OVER_CAP_NGN = `${API_AGENT_CAP_NGN}.01`;

export type AgentCapResult =
  | { readonly state: "refused"; readonly status: number; readonly code: string; readonly message: string; readonly amountNgn: string; readonly checkedAt: string }
  | { readonly state: "unexpected"; readonly status: number; readonly code: string | null; readonly message: string; readonly amountNgn: string; readonly checkedAt: string };

/** The request an over-cap agent would send. Any well-formed bank details do: the cap is checked first. */
export function overCapRequest(now = Date.now()) {
  return {
    amount_ngn: OVER_CAP_NGN,
    bank_code: "058",
    account_number: "0123456789",
    reference: `judge-cap-${now.toString(36)}`,
    refund_to: REGISTRY.treasury,
  };
}

/** Reads the API's answer: 422 over_payment_limit is the refusal we expect. */
export function readCapAnswer(status: number, body: unknown, now = new Date()): AgentCapResult {
  const b = (body ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof b.code === "string" ? b.code : null;
  const message = typeof b.message === "string" ? b.message : "";
  if (status === 422 && code === "over_payment_limit") {
    return { state: "refused", status, code, message, amountNgn: OVER_CAP_NGN, checkedAt: now.toISOString() };
  }
  return { state: "unexpected", status, code, message: message || `the API answered ${status}`, amountNgn: OVER_CAP_NGN, checkedAt: now.toISOString() };
}

export async function checkAgentCap(apiUrl: string, fetcher: typeof fetch = fetch): Promise<AgentCapResult> {
  const res = await fetcher(`${apiUrl}/v1/x402/payouts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(overCapRequest()),
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return readCapAnswer(res.status, body);
}
