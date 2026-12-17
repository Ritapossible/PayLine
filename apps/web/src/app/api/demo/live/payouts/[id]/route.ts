import { PAYOUT_ID, liveError, liveJson, settings } from "@/lib/live-demo/http";
import { LiveDemoError, readLivePayout } from "@/lib/live-demo/payer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Reads a live demo payout from the public x402 route, so the screen can follow it. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  if (!PAYOUT_ID.test(id)) return liveError("invalid_request", "That isn't a payout id.", 400);
  const current = settings();
  if (!current.enabled) return liveError("live_demo_off", current.detail, 503);
  try {
    return liveJson({ payout: await readLivePayout(current.config.apiUrl, id) });
  } catch (e) {
    if (e instanceof LiveDemoError) return liveError(e.code, e.message, e.status === 422 && e.code === "not_found" ? 404 : e.status);
    return liveError("upstream_error", "The PayLine API didn't answer.", 502);
  }
}
