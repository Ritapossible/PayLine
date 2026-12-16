import { nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { payoutSource } from "@payline/stellar";
import { holderOf, isField, payoutSecret } from "@payline/zk";
import { commitReceiptArgs } from "../src/settler.js";

describe("committing a paid payout to the private-receipt tree", () => {
  const key = "ef".repeat(32);

  it("sends the payout's source and the holder derived from PROOF_SECRET, never the secret", () => {
    const [source, holder] = commitReceiptArgs(key, 1001n);
    if (!holder) throw new Error("no holder argument");
    expect(source?.toXDR("base64")).toBe(payoutSource(1001n).toXDR("base64"));
    expect(holder?.toXDR("base64")).toBe(nativeToScVal(holderOf(payoutSecret(key, 1001n)), { type: "u256" }).toXDR("base64"));
    const value = scValToNative(holder) as bigint;
    expect(value).toBe(holderOf(payoutSecret(key, 1001n)));
    expect(isField(value) && value !== 0n).toBe(true);
    expect(value).not.toBe(payoutSecret(key, 1001n));
  });

  it("gives every payout its own holder", () => {
    const holder = (id: bigint) => {
      const v = commitReceiptArgs(key, id)[1];
      if (!v) throw new Error("no holder argument");
      return scValToNative(v) as bigint;
    };
    const a = holder(1001n);
    const b = holder(1002n);
    expect(a).not.toBe(b);
  });
});
