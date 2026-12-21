// The anchor writes receipts and marks bank payouts with calls whose shape
// changed on 21 Dec 2026 (bank proofs, deposits that fund several payouts).
// An older payline_registry would refuse them, so the anchor checks at start.
import { SimulationRefused } from "./chain.js";

export const OLD_REGISTRY_MESSAGE =
  "PAYLINE_CONTRACT_ID is an older payline_registry (it has no bank_proof read); redeploy with pnpm deploy:registry and set the new ID on the anchor, the API and the web app (DEPLOY.md, Before hosting this version)";

/**
 * Throws when the contract refuses `bank_proof`, a read only the current
 * payline_registry has. Any other failure (RPC down) is passed on as it is:
 * the anchor already refuses to start without the chain.
 */
export async function requireCurrentRegistry(read: (method: string) => Promise<unknown>): Promise<void> {
  try {
    await read("bank_proof");
  } catch (error) {
    if (error instanceof SimulationRefused) throw new Error(`refusing to start: ${OLD_REGISTRY_MESSAGE}`);
    throw error;
  }
}
