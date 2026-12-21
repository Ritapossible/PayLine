import { checkBankProof, type BankProofResult } from "@/lib/judge/bank-proof";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A stored proof never changes, so a minute of caching costs nothing.
const TTL_MS = 60_000;
let last: { at: number; result: BankProofResult } | null = null;

/** GET /api/judge/bank-proof: the live run's zkTLS bank proof and its receipt, read from testnet. */
export async function GET(): Promise<Response> {
  if (last && Date.now() - last.at < TTL_MS) return Response.json({ ...last.result, cached: true }, { headers: { "Cache-Control": "no-store" } });
  try {
    const result = await checkBankProof();
    last = { at: Date.now(), result };
    return Response.json({ ...result, cached: false }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: { code: "rpc_unavailable", message: `Stellar testnet RPC could not answer just now (${message}). Try again shortly.` } }, { status: 502 });
  }
}
