import { describe, expect, it } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { transferClaim } from "../src/index.js";

const claim = {
  code: "00",
  description: "SUCCESS",
  accepted: { amount: "1500", status: "PENDING_BILLING", transferId: "API-TRANSFER-613BB-56fd9c42-e9ee-4593-99bd-65599cdd2731" },
  providerHash: "0xc0810fa77d85436da98b02710219792b4b15c278e9a4117c93cb7220133a4df0",
  owner: "0x17f3f0b9379d27e44018b3fea51092d13cf465ff",
  timestampS: 1797854364,
  epoch: 1,
  signature: `0x${"ab".repeat(65)}`,
};

describe("transferClaim", () => {
  it("encodes the contract's TransferClaim with sorted keys", () => {
    const v = transferClaim(claim);
    expect(Object.keys(scValToNative(v) as object)).toEqual([
      "accepted",
      "code",
      "description",
      "epoch",
      "owner",
      "provider_hash",
      "signature",
      "timestamp_s",
    ]);
    const n = scValToNative(v) as Record<string, unknown>;
    expect(n["accepted"]).toEqual({ amount: "1500", status: "PENDING_BILLING", transfer_id: claim.accepted.transferId });
    expect(n["timestamp_s"]).toBe(1797854364n);
    expect((n["signature"] as Buffer).length).toBe(65);
  });

  it("refuses hex of the wrong size", () => {
    expect(() => transferClaim({ ...claim, owner: "0x1234" })).toThrow(/owner/);
    expect(() => transferClaim({ ...claim, signature: "0xzz" })).toThrow(/signature/);
  });
});
