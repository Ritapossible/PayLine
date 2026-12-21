import { describe, expect, it, vi } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { checkAgentCap, OVER_CAP_NGN, overCapRequest, readCapAnswer } from "./agent-cap";
import { PRIVATE_RECEIPT } from "./evidence";
import { claimArg, isTamper, proofArg, tamperedClaim, TAMPERS } from "./zk-check";

describe("private receipt tampering", () => {
  it("leaves the claim as made for none, and changes exactly one field otherwise", () => {
    expect(tamperedClaim("none")).toEqual(PRIVATE_RECEIPT.claim);
    for (const t of TAMPERS.filter((t) => t !== "none")) {
      const changed = Object.entries(tamperedClaim(t)).filter(([k, v]) => PRIVATE_RECEIPT.claim[k as keyof typeof PRIVATE_RECEIPT.claim] !== v);
      expect(changed.map(([k]) => k)).toEqual([t]);
    }
  });

  it("moves the naira floor by one kobo and keeps the context a 32-byte value", () => {
    expect(BigInt(tamperedClaim("ngn_min").ngn_min) - BigInt(PRIVATE_RECEIPT.claim.ngn_min)).toBe(1n);
    expect(tamperedClaim("context").context).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("accepts only the known tampers", () => {
    expect(isTamper("ngn_min")).toBe(true);
    expect(isTamper("amount")).toBe(false);
    expect(isTamper(null)).toBe(false);
  });

  it("builds the contract's structs with their fields in sorted order", () => {
    const claim = scValToNative(claimArg(tamperedClaim("none"))) as Record<string, unknown>;
    expect(Object.keys(claim)).toEqual([...Object.keys(claim)].sort());
    expect(claim["ngn_min"]).toBe(100000n);
    expect(claim["reference_date"]).toBe(PRIVATE_RECEIPT.claim.reference_date);
    const proof = scValToNative(proofArg()) as Record<string, Uint8Array>;
    expect([proof["a"]?.length, proof["b"]?.length, proof["c"]?.length]).toEqual([64, 128, 64]);
  });
});

describe("agent cap check", () => {
  it("asks for one kobo over the cap, with a fresh reference", () => {
    expect(OVER_CAP_NGN).toBe("50000.01");
    const a = overCapRequest(1);
    const b = overCapRequest(2);
    expect(a.amount_ngn).toBe("50000.01");
    expect(a.reference).not.toBe(b.reference);
    expect(a.refund_to).toMatch(/^G[A-Z2-7]{55}$/);
  });

  it("reports 422 over_payment_limit as refused, and anything else as unexpected", () => {
    expect(readCapAnswer(422, { code: "over_payment_limit", message: "agents can pay at most ₦50,000.00" }).state).toBe("refused");
    expect(readCapAnswer(402, { code: "payment_required" }).state).toBe("unexpected");
    expect(readCapAnswer(500, null)).toMatchObject({ state: "unexpected", code: null, message: "the API answered 500" });
  });

  it("posts to the API's x402 route", async () => {
    const fetcher = vi.fn(async () => Response.json({ code: "over_payment_limit", message: "no" }, { status: 422 }));
    const result = await checkAgentCap("https://api.example.test", fetcher as unknown as typeof fetch);
    expect(result.state).toBe("refused");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.test/v1/x402/payouts");
    expect(JSON.parse(String(init.body))).toMatchObject({ amount_ngn: "50000.01" });
  });
});
