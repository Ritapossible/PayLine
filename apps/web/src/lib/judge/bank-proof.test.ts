import { nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { checkBankProof } from "./bank-proof";
import { BANK_PROOF, REGISTRY } from "./evidence";

const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k] as xdr.ScVal })),
  );

const proofVal = struct({
  source: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Payout"), nativeToScVal(BANK_PROOF.payoutId, { type: "u64" })]),
  code: xdr.ScVal.scvString("00"),
  description: xdr.ScVal.scvString("SUCCESS"),
  status: xdr.ScVal.scvString("PENDING_BILLING"),
  transfer_id: xdr.ScVal.scvString("API-TRANSFER-613BB-241aa7b8-cd00-426c-b15d-22dbda7237c3"),
  amount_kobo: nativeToScVal(150_000n, { type: "i128" }),
  claim_id: xdr.ScVal.scvBytes(Buffer.from("86".repeat(32), "hex")),
  attestor: xdr.ScVal.scvBytes(Buffer.from(BANK_PROOF.attestor.slice(2), "hex")),
  observed_at: nativeToScVal(1_797_855_150n, { type: "u64" }),
  ledger: nativeToScVal(1_234_567, { type: "u32" }),
});
const receiptVal = (kobo: bigint) => struct({ ngn_out: nativeToScVal(kobo, { type: "i128" }), status: nativeToScVal(0, { type: "u32" }) });

/** Answers simulations by contract and method. */
function fakeServer(answers: Record<string, xdr.ScVal>): rpc.Server {
  return {
    async simulateTransaction(tx: { operations: { func: { invokeContract: { functionName: string | Uint8Array; contractAddress: { toString(): string } } } }[] }) {
      const call = tx.operations[0]?.func.invokeContract;
      const key = `${call?.functionName.toString()}`;
      const retval = answers[key];
      if (!retval) return { error: "HostError: Error(Contract, #2)", latestLedger: 100, id: "1", _parsed: true, events: [] };
      return { latestLedger: 2_000_000, result: { retval, auth: [] }, id: "1", _parsed: true, events: [], transactionData: {}, minResourceFee: "0", cost: {} };
    },
  } as unknown as rpc.Server;
}

describe("judge bank proof", () => {
  it("reads the proved transfer and the receipt it paid", async () => {
    const r = await checkBankProof(fakeServer({ proof: proofVal, receipt: receiptVal(150_000n) }));
    expect(r).toMatchObject({
      contractId: BANK_PROOF.contractId,
      registryId: REGISTRY.contractId,
      payout: `Payout(${BANK_PROOF.payoutId})`,
      status: "PENDING_BILLING",
      provedNgn: "1500.00",
      receiptNgn: "1500.00",
      amountsMatch: true,
      attestor: BANK_PROOF.attestor,
      observedAt: "2026-12-21T12:12:30.000Z",
      provedAtLedger: 1_234_567,
      claimId: `0x${"86".repeat(32)}`,
    });
  });

  it("shows a mismatch rather than hiding it", async () => {
    const r = await checkBankProof(fakeServer({ proof: proofVal, receipt: receiptVal(150_100n) }));
    expect(r.amountsMatch).toBe(false);
  });

  it("fails when there is no proof or the RPC refuses", async () => {
    await expect(checkBankProof(fakeServer({ proof: xdr.ScVal.scvVoid(), receipt: receiptVal(150_000n) }))).rejects.toThrow(/no proof/);
    await expect(checkBankProof(fakeServer({ receipt: receiptVal(150_000n) }))).rejects.toThrow(/proof\(\) failed/);
  });
});
