// PayLine's own x402 facilitator, run inside the API.
//
// The public facilitator at x402.org refuses any Stellar payment whose network
// fee is above 50,000 stroops. While testnet storage rent is high, an agent's
// signed USDC transfer costs about twice that (most of it is rent on the
// signature's nonce), so every agent payment came back 402. Running the same
// open-source facilitator here lets the API set its own fee ceiling.
//
// Nothing about what is checked changes: the facilitator still simulates the
// payment, checks the amount, the asset, the recipient (payTo) and the
// network, and refuses a payment that would move its own funds. It holds XLM
// only and pays each payment's network fee; the agent's USDC goes straight
// from the agent to the anchor.
import type { FacilitatorClient } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import type { LocalFacilitatorConfig } from "./config.js";
import type { RateStore } from "./rate-limit.js";

const DAY_MS = 24 * 60 * 60_000;

export const X402_TESTNET = "stellar:testnet" as const;

export class LocalFacilitator implements FacilitatorClient {
  readonly address: string;
  readonly #facilitator: x402Facilitator;
  readonly #budget: { store: RateStore; maxPerDay: number; now: () => number } | undefined;

  /**
   * `budget` caps settlements per UTC day across every API copy (a shared store), so the XLM the
   * facilitator can spend in a day is at most maxSettlesPerDay × maxFeeStroops.
   */
  constructor(config: LocalFacilitatorConfig, options: { rpcUrl?: string; store?: RateStore; now?: () => number } = {}) {
    this.#budget = options.store ? { store: options.store, maxPerDay: config.maxSettlesPerDay, now: options.now ?? Date.now } : undefined;
    if (config.maxFeeStroops > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("the facilitator's fee ceiling is too large");
    const signer = createEd25519Signer(config.signer.secret(), X402_TESTNET);
    this.address = signer.address;
    this.#facilitator = new x402Facilitator().register(
      X402_TESTNET,
      new ExactStellarScheme([signer], {
        maxTransactionFeeStroops: Number(config.maxFeeStroops),
        ...(options.rpcUrl ? { rpcConfig: { url: options.rpcUrl } } : {}),
      }),
    );
  }

  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    return this.#facilitator.verify(payload, requirements);
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    if (this.#budget) {
      const now = this.#budget.now();
      const count = await this.#budget.store.increment("x402_facilitator_settle", now - (now % DAY_MS), DAY_MS);
      if (count > this.#budget.maxPerDay) {
        // Nothing is sent, so nothing moved: the payout stays payable, through the next day's budget.
        return { success: false, errorReason: "facilitator_daily_budget", errorMessage: `the facilitator settles at most ${this.#budget.maxPerDay} payments a day; try again tomorrow (UTC)`, transaction: "", network: requirements.network };
      }
    }
    return this.#facilitator.settle(payload, requirements);
  }

  getSupported(): Promise<SupportedResponse> {
    return Promise.resolve(this.#facilitator.getSupported() as SupportedResponse);
  }
}
