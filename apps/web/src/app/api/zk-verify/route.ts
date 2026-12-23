import { StrKey } from "@stellar/stellar-sdk";
import { VERIFIABLE_REGISTRIES, type ReceiptClaim } from "@/lib/judge/evidence";
import { verifyOnChain, type ProofHex } from "@/lib/judge/zk-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEX = (bytes: number) => new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
const U256 = /^0x[0-9a-fA-F]{1,64}$/;
const INT = /^-?[0-9]{1,40}$/;

// A simulation only, but still an RPC call: a few per minute per address is plenty. The count is
// per server instance (Vercel runs several), so it slows a caller down rather than capping them;
// what bounds the route is that it only asks PayLine's own registries (VERIFIABLE_REGISTRIES).
const WINDOW_MS = 60_000;
const PER_WINDOW = 20;
const hits = new Map<string, number[]>();
function limited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > PER_WINDOW;
}

function parse(body: unknown): { contractId: string; proof: ProofHex; claim: ReceiptClaim } | null {
  if (!body || typeof body !== "object") return null;
  const { contract_id, proof, claim } = body as Record<string, unknown>;
  if (typeof contract_id !== "string" || !StrKey.isValidContract(contract_id) || !VERIFIABLE_REGISTRIES.has(contract_id)) return null;
  const p = proof as Record<string, unknown> | undefined;
  if (!p || typeof p.a !== "string" || typeof p.b !== "string" || typeof p.c !== "string") return null;
  if (!HEX(64).test(p.a) || !HEX(128).test(p.b) || !HEX(64).test(p.c)) return null;
  const c = claim as Record<string, unknown> | undefined;
  if (!c) return null;
  const ints = ["rate_min", "rate_max", "max_fee_usdc", "ngn_min", "ngn_max"] as const;
  const u256s = ["root", "context", "receipt_tag"] as const;
  if (!ints.every((k) => typeof c[k] === "string" && INT.test(c[k] as string))) return null;
  if (!u256s.every((k) => typeof c[k] === "string" && U256.test(c[k] as string))) return null;
  if (!Number.isInteger(c.reference_date) || !Number.isInteger(c.max_gap_bps)) return null;
  const claimOut = Object.fromEntries([...ints, ...u256s, "reference_date", "max_gap_bps"].map((k) => [k, c[k]])) as ReceiptClaim;
  return { contractId: contract_id, proof: { a: p.a, b: p.b, c: p.c }, claim: claimOut };
}

/** POST /api/zk-verify { contract_id, proof, claim }: the contract's own verify_receipt_proof answer, simulated on testnet. */
export async function POST(request: Request): Promise<Response> {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited(ip)) return Response.json({ error: { code: "rate_limited", message: "Too many checks. Try again in a minute." } }, { status: 429 });
  const input = parse(await request.json().catch(() => null));
  if (!input) return Response.json({ error: { code: "invalid_request", message: "Send contract_id (a PayLine registry), proof {a, b, c} and claim as the API returns them." } }, { status: 400 });
  try {
    const result = await verifyOnChain(input.contractId, input.proof, input.claim);
    return Response.json({ ...result, contract_id: input.contractId, checked_at: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: { code: "rpc_unavailable", message: `Stellar testnet could not answer just now (${message}).` } }, { status: 502 });
  }
}
