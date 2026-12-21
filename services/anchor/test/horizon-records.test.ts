import { describe, expect, it } from "vitest";
import type { Horizon } from "@stellar/stellar-sdk";
import { toIncoming } from "../src/deposits.js";

const ANCHOR = "GDF6AAMXSE2SQTUMVHO7BWFPLXVEHTUJDNX6C3HE3LO5Y7UJ2YMBAS6U";
const PAYER = "GBHT4FUDJDVIQQ4OAWZUWA5MLHAUKL7HOTQXCH7ANG4D5GJU5VFRMYIX";
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const usdc = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER };

// Shape copied from Horizon testnet for a SEP-41 transfer to a muxed anchor address (tx e8cd84c9...).
const sorobanRecord = (changes: object[], ok = true) =>
  ({
    id: "26949837450690561",
    paging_token: "26949837450690561",
    transaction_successful: ok,
    type: "invoke_host_function",
    created_at: "2026-12-16T05:03:13Z",
    transaction_hash: "e8cd84c9e84810b423cede2d68fec24bb17794b8d05ab82fe876425132aedecf",
    asset_balance_changes: changes,
  }) as unknown as Horizon.ServerApi.OperationRecord;

describe("toIncoming", () => {
  it("reads an x402-style token transfer to a muxed address", () => {
    const [p, ...rest] = toIncoming(
      sorobanRecord([{ ...usdc, type: "transfer", from: PAYER, to: ANCHOR, amount: "1.0890817", destination_muxed_id: "1042" }]),
      ANCHOR,
      ISSUER,
    );
    expect(rest).toEqual([]);
    expect(p).toEqual({
      operationId: "26949837450690561",
      pagingToken: "26949837450690561",
      txHash: "e8cd84c9e84810b423cede2d68fec24bb17794b8d05ab82fe876425132aedecf",
      from: PAYER,
      muxId: 1042n,
      memoId: null,
      amountUsdc: 10_890_817n,
      receivedAt: new Date("2026-12-16T05:03:13Z"),
    });
  });

  it("ignores failed calls, other assets, other recipients and non-transfers", () => {
    const ok = { ...usdc, type: "transfer", from: PAYER, to: ANCHOR, amount: "1" };
    expect(toIncoming(sorobanRecord([ok], false), ANCHOR, ISSUER)).toEqual([]);
    expect(toIncoming(sorobanRecord([{ ...ok, asset_issuer: PAYER }]), ANCHOR, ISSUER)).toEqual([]);
    expect(toIncoming(sorobanRecord([{ ...ok, to: PAYER }]), ANCHOR, ISSUER)).toEqual([]);
    expect(toIncoming(sorobanRecord([{ ...ok, type: "mint" }]), ANCHOR, ISSUER)).toEqual([]);
  });

  it("gives each transfer in one call its own id, and moves the cursor only after the last", () => {
    const t = { ...usdc, type: "transfer", from: PAYER, to: ANCHOR };
    const payments = toIncoming(sorobanRecord([{ ...t, amount: "1", destination_muxed_id: "1" }, { ...t, amount: "2" }]), ANCHOR, ISSUER, "prev");
    expect(payments.map((p) => [p.operationId, p.pagingToken, p.muxId])).toEqual([
      ["26949837450690561-0", "prev", 1n],
      ["26949837450690561-1", "26949837450690561", null],
    ]);
  });

  it("still reads classic payments", () => {
    const classic = {
      id: "1",
      paging_token: "1",
      transaction_successful: true,
      type: "payment",
      created_at: "2026-12-15T10:00:00Z",
      transaction_hash: "ab",
      from: PAYER,
      to: ANCHOR,
      to_muxed_id: "7",
      amount: "3.5",
      ...usdc,
    } as unknown as Horizon.ServerApi.OperationRecord;
    expect(toIncoming(classic, ANCHOR, ISSUER)).toMatchObject([{ muxId: 7n, amountUsdc: 35_000_000n }]);
  });

  it("reads a memo id from the joined transaction, and nothing else", () => {
    const classic = (attr: object | undefined) =>
      ({
        id: "1",
        paging_token: "1",
        transaction_successful: true,
        type: "payment",
        created_at: "2026-12-21T10:00:00Z",
        transaction_hash: "ab".repeat(32),
        from: PAYER,
        to: ANCHOR,
        amount: "3.5",
        ...usdc,
        ...(attr ? { transaction_attr: attr } : {}),
      }) as unknown as Horizon.ServerApi.OperationRecord;
    expect(toIncoming(classic({ memo_type: "id", memo: "1042" }), ANCHOR, ISSUER)).toMatchObject([{ muxId: null, memoId: 1042n }]);
    expect(toIncoming(classic({ memo_type: "text", memo: "1042" }), ANCHOR, ISSUER)).toMatchObject([{ memoId: null }]);
    expect(toIncoming(classic({ memo_type: "id", memo: "18446744073709551616" }), ANCHOR, ISSUER)).toMatchObject([{ memoId: null }]);
    expect(toIncoming(classic(undefined), ANCHOR, ISSUER)).toMatchObject([{ memoId: null }]);
  });
});
