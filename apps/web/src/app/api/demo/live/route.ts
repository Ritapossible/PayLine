import { liveJson, maskAccount, settings } from "@/lib/live-demo/http";
import { payerDeps } from "@/lib/live-demo/wallet";
import { issueToken, tokenKey } from "@/lib/live-demo/token";
import { SETTLEMENT_LABEL } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

let health: { apiUrl: string; ok: boolean; at: number } | null = null;

/** Is the hosted API answering? Checked at most every 30 seconds. */
async function apiUp(apiUrl: string): Promise<boolean> {
  if (health && health.apiUrl === apiUrl && Date.now() - health.at < 30_000) return health.ok;
  let ok = false;
  try {
    const res = await fetch(`${apiUrl}/health`, { cache: "no-store", signal: AbortSignal.timeout(2_500) });
    ok = res.ok;
  } catch {
    ok = false;
  }
  health = { apiUrl, ok, at: Date.now() };
  return ok;
}

/** Whether the live testnet step can run, and its limits. Never includes the wallet's secret. */
export async function GET(): Promise<Response> {
  const current = settings();
  if (!current.enabled) {
    return liveJson({ enabled: false, reason: current.reason, message: current.detail, network: "stellar:testnet", settlement: SETTLEMENT_LABEL });
  }
  const { config } = current;
  const up = await apiUp(config.apiUrl);
  const key = tokenKey(process.env);
  return liveJson({
    enabled: up,
    reason: up ? null : "api_down",
    message: up ? null : "The PayLine API isn't answering right now.",
    network: "stellar:testnet",
    settlement: SETTLEMENT_LABEL,
    limits: { min_amount_ngn: config.minNgn, max_amount_ngn: config.maxNgn, max_usdc: config.maxUsdc },
    bank: { bank_code: config.bankCode, account_masked: maskAccount(config.accountNumber) },
    payer: payerDeps(config).payerAddress,
    // The send route asks for this; it lasts ten minutes.
    token: up && key ? issueToken(key) : null,
  });
}
