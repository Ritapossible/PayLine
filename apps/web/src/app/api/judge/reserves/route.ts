import { checkReserves, type ReservesResult } from "@/lib/judge/reserves";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Reserves move with every payout, so the answer is cached briefly, just
// enough that a burst of clicks costs one RPC round.
const TTL_MS = 15_000;
let last: { at: number; result: ReservesResult } | null = null;

/** GET /api/judge/reserves: reserves() and oracle_rate() on testnet, simulated. */
export async function GET(): Promise<Response> {
  if (last && Date.now() - last.at < TTL_MS) return Response.json({ ...last.result, cached: true }, { headers: { "Cache-Control": "no-store" } });
  try {
    const result = await checkReserves();
    last = { at: Date.now(), result };
    return Response.json({ ...result, cached: false }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: { code: "rpc_unavailable", message: `Stellar testnet RPC could not answer just now (${message}). Try again shortly.` } }, { status: 502 });
  }
}
