/**
 * Builds the demo payer's x402 wallet from LIVE_DEMO_PAYER_SECRET. Imported
 * only by the /api/demo/live route handlers, which run on the server: the
 * secret never reaches the browser, and the public address is the only thing
 * about the wallet that leaves this module.
 */
import { MuxedAccount } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import type { LiveDemoConfig } from "./config";
import { LIVE_NETWORK, type PayerDeps } from "./payer";

let cached: { key: string; deps: PayerDeps } | null = null;

export function payerDeps(config: LiveDemoConfig): PayerDeps {
  const key = `${config.apiUrl}|${config.payerSecret}|${config.maxUsdc}`;
  if (cached?.key === key) return cached.deps;
  const signer = createEd25519Signer(config.payerSecret, LIVE_NETWORK);
  const client = x402Client.fromConfig({
    schemes: [{ network: LIVE_NETWORK, client: new ExactStellarScheme(signer) }],
    // The wallet's own cap, checked again by the x402 client before it signs.
    spendControls: { maxAmountPerPayment: `$${config.maxUsdc}` },
  });
  const deps: PayerDeps = {
    apiUrl: config.apiUrl,
    payerAddress: signer.address,
    http: new x402HTTPClient(client),
    baseAccountOf: (address) => MuxedAccount.fromAddress(address, "0").baseAccount().accountId(),
  };
  cached = { key, deps };
  return deps;
}
