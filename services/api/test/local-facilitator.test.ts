import { Keypair } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { LocalFacilitator } from "../src/local-facilitator.js";
import { MemoryRateStore } from "../src/rate-limit.js";

describe("LocalFacilitator daily budget", () => {
  it("refuses to settle past its daily budget without sending anything, and settles again the next UTC day", async () => {
    let now = Date.UTC(2026, 11, 23, 10);
    const f = new LocalFacilitator({ signer: Keypair.random(), maxFeeStroops: 500_000n, maxSettlesPerDay: 2 }, { store: new MemoryRateStore(), now: () => now });
    const requirements = { network: "stellar:testnet" } as unknown as PaymentRequirements;
    // An empty payload is refused by the real facilitator; past the budget it is never asked.
    const payload = {} as PaymentPayload;
    const attempt = () => f.settle(payload, requirements).catch((e: unknown) => ({ success: "asked the facilitator", error: String(e) }));
    expect((await attempt()).success).not.toBe(false);
    expect((await attempt()).success).not.toBe(false);
    expect(await attempt()).toMatchObject({ success: false, errorReason: "facilitator_daily_budget", transaction: "" });
    now = Date.UTC(2026, 11, 24, 0, 1);
    expect((await attempt()).success).not.toBe(false);
  });
});
