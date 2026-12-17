import { DEMO_LIMITS, demoBanks } from "@/lib/sample";
import { SETTLEMENT_LABEL } from "@/lib/types";
import { json, options } from "./shared";

export const dynamic = "force-dynamic";

/** A public, keyless description of the demo for people and agents. Sample data only. */
export function GET(request: Request): Response {
  const origin = new URL(request.url).origin;
  return json({
    name: "PayLine demo",
    sample: true,
    about: "Sample quotes and name checks for USDC to naira payouts. No key, no sign-up, no money moves, nothing is written on-chain.",
    network: "stellar:testnet",
    settlement: SETTLEMENT_LABEL,
    limits: { min_amount_ngn: DEMO_LIMITS.minNgn, max_amount_ngn: DEMO_LIMITS.maxNgn },
    banks: demoBanks(),
    endpoints: {
      resolve: `${origin}/api/demo/resolve?bank_code=058&account_number=0123456789`,
      quote: `${origin}/api/demo/quote?bank_code=058&account_number=0123456789&amount_ngn=50000`,
      live: `${origin}/api/demo/live`,
    },
    live: "GET /api/demo/live says whether the live testnet step is on. It runs for people on this site; agents pay the real API over x402 instead (see /llms.txt).",
    docs: `${origin}/llms.txt`,
  });
}

export const OPTIONS = options;
