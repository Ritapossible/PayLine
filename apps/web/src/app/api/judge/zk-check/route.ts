import { checkOnChain, isTamper, type ZkCheckResult } from "@/lib/judge/zk-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The answer for a given proof and claim never changes, so one RPC call per
// variant every ten minutes is plenty, whoever is clicking.
const TTL_MS = 10 * 60_000;
const cache = new Map<string, { at: number; result: ZkCheckResult }>();

/** GET /api/judge/zk-check?tamper=none|ngn_min|context|rate_max: verify_receipt_proof on testnet, simulated. */
export async function GET(request: Request): Promise<Response> {
  const tamper = new URL(request.url).searchParams.get("tamper") ?? "none";
  if (!isTamper(tamper)) return Response.json({ error: { code: "invalid_request", message: "tamper must be none, ngn_min, context or rate_max" } }, { status: 400 });
  const hit = cache.get(tamper);
  if (hit && Date.now() - hit.at < TTL_MS) return Response.json({ ...hit.result, cached: true }, { headers: { "Cache-Control": "no-store" } });
  try {
    const result = await checkOnChain(tamper);
    cache.set(tamper, { at: Date.now(), result });
    return Response.json({ ...result, cached: false }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: { code: "rpc_unavailable", message: `Stellar testnet RPC could not answer just now (${message}). Try again shortly.` } }, { status: 502 });
  }
}
