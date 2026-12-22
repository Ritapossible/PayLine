/**
 * The hosted demo payroll, reached through this site's server
 * (/api/demo/payroll), which forwards to the PayLine API's /v1/demo/payroll.
 * The API decides everything: who is paid, how much, how often. This side
 * only passes the request on and never holds a key.
 */

export interface DemoPayrollStatus {
  readonly treasury: string;
  readonly treasury_url: string;
  readonly usdc_balance: string;
  readonly gross_usdc_per_payee: string;
  readonly ready_payees: number;
  readonly runs_today: number;
  readonly max_runs_per_day: number;
  readonly next_run_at: string | null;
}

export interface DemoPayrollRun {
  readonly id: string;
  readonly run_id: string;
  readonly status: string;
  readonly reference_rate: string;
  readonly totals: {
    readonly gross_usdc: string;
    readonly fee_usdc: string;
    readonly total_usdc: string;
    readonly naira_leg_usdc: string;
    readonly usdc_leg_usdc: string;
    readonly amount_ngn: string;
  };
  readonly legs: readonly { readonly payee_id: number; readonly status: string; readonly naira_bps: number; readonly gross_usdc: string }[];
  readonly transactions: readonly { readonly status: string; readonly hash: string; readonly url: string | null }[];
  readonly created_at: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The API's base URL for server routes, or null when no hosted API is set. */
export function demoPayrollApiUrl(env: Env): string | null {
  const raw = env["PAYLINE_API_URL"]?.trim() || env["NEXT_PUBLIC_PAYLINE_API_URL"]?.trim() || "";
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

const OFF = { error: { code: "demo_off", message: "The demo payroll runs once PayLine's API is hosted." } };

/** Forwards GET or POST to the API's /v1/demo/payroll and passes its answer on (status and JSON body). */
export async function forwardDemoPayroll(method: "GET" | "POST", env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const api = demoPayrollApiUrl(env);
  if (!api) return Response.json(OFF, { status: 503, headers: { "Cache-Control": "no-store" } });
  let res: Response;
  try {
    // A run waits for its transaction to land: allow it a minute.
    res = await fetchImpl(`${api}/v1/demo/payroll`, { method, cache: "no-store", signal: AbortSignal.timeout(method === "POST" ? 90_000 : 15_000) });
  } catch {
    return Response.json({ error: { code: "api_unreachable", message: "PayLine's API did not answer. Try again in a minute." } }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return Response.json({ error: { code: "api_unreachable", message: `PayLine's API answered ${res.status} without JSON.` } }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  // The API's errors are { code, message }; this site's routes answer { error: { code, message } }.
  const failed = !res.ok && body && typeof body === "object" && "code" in body;
  return Response.json(failed ? { error: body } : body, { status: res.status, headers: { "Cache-Control": "no-store" } });
}
