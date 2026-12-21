import { nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { checkReserves, contractErrorCode, units } from "./reserves";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] as xdr.ScVal })),
  );

const ANCHOR = "GDF6AAMXSE2SQTUMVHO7BWFPLXVEHTUJDNX6C3HE3LO5Y7UJ2YMBAS6U";
const reservesVal = struct({
  anchor: nativeToScVal(ANCHOR, { type: "address" }),
  held_usdc: nativeToScVal(10_200_598_433n, { type: "i128" }),
  owed_usdc: nativeToScVal(10_849_726n, { type: "i128" }),
  owed_kobo: nativeToScVal(150_000n, { type: "i128" }),
  open_receipts: nativeToScVal(1, { type: "u32" }),
  covered: xdr.ScVal.scvBool(true),
});
const oracleVal = struct({
  rate: nativeToScVal(13_920_820_464n, { type: "i128" }),
  ngn_timestamp: nativeToScVal(1_797_850_787n, { type: "u64" }),
  usdc_timestamp: nativeToScVal(1_797_850_800n, { type: "u64" }),
});

type Answer = { retval: xdr.ScVal } | { error: string };

/** Answers simulations by the contract method called. */
function fakeServer(answers: Record<string, Answer>): rpc.Server {
  return {
    async simulateTransaction(tx: { operations: { func: { invokeContract: { functionName: string | Uint8Array } } }[] }) {
      const [op] = tx.operations;
      const method = String(op?.func.invokeContract.functionName);
      const a = answers[method];
      if (!a) throw new Error(`unexpected call ${method}`);
      if ("error" in a) return { error: a.error, latestLedger: 100, id: "1", _parsed: true, events: [] };
      return { latestLedger: 2_000_000, result: { retval: a.retval, auth: [] }, id: "1", _parsed: true, events: [], transactionData: {}, minResourceFee: "0", cost: {} };
    },
  } as unknown as rpc.Server;
}

describe("judge reserves", () => {
  it("formats integer amounts by their decimals", () => {
    expect(units(10_849_726n, 7)).toBe("1.0849726");
    expect(units(150_000n, 2)).toBe("1500.00");
    expect(units(5n, 7)).toBe("0.0000005");
    expect(units(42n, 0)).toBe("42");
    expect(() => units(-1n, 2)).toThrow(RangeError);
  });

  it("finds the contract error number in a failed simulation", () => {
    expect(contractErrorCode("HostError: Error(Contract, #25)\n\nEvent log...")).toBe(25);
    expect(contractErrorCode("network timeout")).toBeNull();
  });

  it("reads reserves and the oracle rate", async () => {
    const r = await checkReserves(fakeServer({ reserves: { retval: reservesVal }, oracle_rate: { retval: oracleVal } }));
    expect(r).toMatchObject({
      anchor: ANCHOR,
      heldUsdc: "1020.0598433",
      owedUsdc: "1.0849726",
      owedNgn: "1500.00",
      openReceipts: 1,
      covered: true,
      latestLedger: 2_000_000,
      oracle: { available: true, rate: "1392.0820464", ngnPriceAt: "2026-12-21T10:59:47.000Z", usdcPriceAt: "2026-12-21T11:00:00.000Z" },
    });
  });

  it("reports a stale oracle as unavailable rather than failing the check", async () => {
    const r = await checkReserves(fakeServer({ reserves: { retval: reservesVal }, oracle_rate: { error: "HostError: Error(Contract, #25)" } }));
    expect(r.oracle).toEqual({ available: false, reason: "an oracle price is older than the contract allows" });
    expect(r.covered).toBe(true);
  });

  it("fails when the RPC cannot answer", async () => {
    await expect(checkReserves(fakeServer({ reserves: { error: "boom" }, oracle_rate: { retval: oracleVal } }))).rejects.toThrow(/reserves\(\) failed/);
    await expect(checkReserves(fakeServer({ reserves: { retval: reservesVal }, oracle_rate: { error: "Error(Contract, #3)" } }))).rejects.toThrow(/oracle_rate\(\) failed/);
  });
});
