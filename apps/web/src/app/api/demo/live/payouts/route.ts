import { fromThisSite, liveError, liveJson, settings, visitorKey } from "@/lib/live-demo/http";
import { LiveDemoError, startLivePayout } from "@/lib/live-demo/payer";
import { oneAtATime, perDay, perInstance, perVisitor } from "@/lib/live-demo/rate-limit";
import { checkToken, tokenKey } from "@/lib/live-demo/token";
import { payerDeps } from "@/lib/live-demo/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Starts one live payout: the demo wallet pays PayLine over x402 on Stellar
 * testnet and PayLine pays the sandbox bank account. The visitor picks only
 * the amount, inside the demo's limits; the bank account is fixed by the host.
 * Only a page on this site can call it (Origin), with the short-lived token
 * GET /api/demo/live issued, inside per-visitor, hourly and daily limits.
 */
export async function POST(request: Request): Promise<Response> {
  if (!fromThisSite(request)) return liveError("forbidden", "The live demo only answers this site.", 403);
  const current = settings();
  if (!current.enabled) return liveError("live_demo_off", current.detail, 503);
  const { config } = current;
  const key = tokenKey(process.env);
  const token = key ? checkToken(key, request.headers.get("x-live-demo-token")) : "invalid";
  if (token !== "ok") {
    return liveError(token === "expired" ? "token_expired" : "forbidden", token === "expired" ? "This page has been open a while. Try again." : "Start the live demo from the /demo page.", 403);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return liveError("invalid_request", "Send JSON with amount_ngn.", 400);
  }
  const raw = (body as { amount_ngn?: unknown } | null)?.amount_ngn;
  const amount = typeof raw === "number" ? raw : typeof raw === "string" && /^[0-9]{1,7}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(amount) || amount < config.minNgn || amount > config.maxNgn) {
    return liveError("invalid_amount", `Pick a whole naira amount from ₦${config.minNgn.toLocaleString("en-NG")} to ₦${config.maxNgn.toLocaleString("en-NG")}.`, 422);
  }

  const visitor = visitorKey(request);
  const mine = perVisitor.take(visitor);
  if (!mine.ok) return liveError("rate_limited", "You've run the live demo a few times already. Try again in a few minutes.", 429, { "Retry-After": String(mine.retryAfter) });
  const site = perInstance.take("all");
  if (!site.ok) {
    perVisitor.refund(visitor);
    return liveError("rate_limited", "The live demo has had a lot of runs this hour. The sample walk-through still works.", 429, { "Retry-After": String(site.retryAfter) });
  }
  const day = perDay.take("all", Date.now(), config.dailyCap);
  if (!day.ok) {
    perVisitor.refund(visitor);
    perInstance.refund("all");
    return liveError("rate_limited", "The live demo has used today's test USDC. The sample walk-through still works.", 429, { "Retry-After": String(day.retryAfter) });
  }

  try {
    const started = await oneAtATime(() =>
      startLivePayout(payerDeps(config), {
        amountNgn: amount,
        bankCode: config.bankCode,
        accountNumber: config.accountNumber,
        maxUsdc: config.maxUsdc,
        reference: `live-demo-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`,
      }),
    );
    return liveJson({ payout: started.payout, payment_tx: started.paymentTx }, 201);
  } catch (e) {
    if (e instanceof LiveDemoError) {
      // Refused before anything was signed: give the visitor's try back.
      if (!e.mayHavePaid) {
        perVisitor.refund(visitor);
        perInstance.refund("all");
        perDay.refund("all");
      }
      return liveError(e.code, e.message, e.status);
    }
    console.error("live demo payout failed", e instanceof Error ? e.message : "unknown error");
    return liveError("upstream_error", "The live payout couldn't start. Nothing more will be paid for this try.", 502);
  }
}
