import { checkAgentCap, type AgentCapResult } from "@/lib/judge/agent-cap";
import { apiUrl } from "@/lib/live-demo/config";
import { fromThisSite, visitorKey } from "@/lib/live-demo/http";
import { FixedWindowLimiter } from "@/lib/live-demo/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const perVisitor = new FixedWindowLimiter({ limit: 10, windowMs: 10 * 60_000 });
let last: { at: number; result: AgentCapResult } | null = null;

/**
 * POST /api/judge/agent-cap: asks the hosted API for an x402 payout one kobo
 * over the agent cap and reports the refusal. Same-origin only; each visitor
 * gets a few tries, and a fresh answer at most every 15 seconds.
 */
export async function POST(request: Request): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  if (!fromThisSite(request)) return Response.json({ error: { code: "forbidden", message: "Run this check from the PayLine site." } }, { status: 403, headers });
  const api = apiUrl(process.env);
  if (!api) return Response.json({ error: { code: "api_not_hosted", message: "This check runs against the hosted PayLine API, which isn't connected yet." } }, { status: 503, headers });
  const limit = perVisitor.take(visitorKey(request));
  if (!limit.ok) return Response.json({ error: { code: "rate_limited", message: `Try again in ${limit.retryAfter} seconds.` } }, { status: 429, headers: { ...headers, "Retry-After": String(limit.retryAfter) } });
  if (last && Date.now() - last.at < 15_000) return Response.json(last.result, { headers });
  try {
    const result = await checkAgentCap(api);
    last = { at: Date.now(), result };
    return Response.json(result, { headers });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: { code: "api_unavailable", message: `The PayLine API isn't answering right now (${message}).` } }, { status: 502, headers });
  }
}
