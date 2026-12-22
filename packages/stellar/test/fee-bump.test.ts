import { describe, expect, it } from "vitest";
import { Account, Contract, FeeBumpTransaction, Keypair, Networks, SorobanDataBuilder, Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { MAX_TX_FEE, assembleForNetwork, innerOf, needsFeeBump, signForNetwork } from "../src/fee-bump.js";

const signer = Keypair.random();
const CONTRACT = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";

function raw(): Transaction {
  return new TransactionBuilder(new Account(signer.publicKey(), "41"), { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(CONTRACT).call("config"))
    .setTimeout(60)
    .build();
}

function simulation(minResourceFee: bigint): rpc.Api.SimulateTransactionSuccessResponse {
  return {
    id: "1",
    latestLedger: 1,
    events: [],
    _parsed: true,
    minResourceFee: minResourceFee.toString(),
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
    transactionData: new SorobanDataBuilder().setResources(1_000_000, 1_000, 3_200).setResourceFee(minResourceFee.toString()),
  } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
}

describe("signForNetwork", () => {
  it("sends a transaction whose fee fits as it is, signed", () => {
    const tx = signForNetwork(raw(), simulation(5_000_000n), signer, Networks.TESTNET);
    expect(tx).toBeInstanceOf(Transaction);
    expect(BigInt((tx as Transaction).fee)).toBe(5_001_000n);
    expect(tx.signatures).toHaveLength(1);
  });

  it("wraps a transaction whose rent is above a uint32 fee in a fee bump the signer pays", () => {
    const rent = 7_000_000_000n; // 700 XLM, as testnet charged for one receipt in December 2026
    const tx = signForNetwork(raw(), simulation(rent), signer, Networks.TESTNET);
    expect(tx).toBeInstanceOf(FeeBumpTransaction);
    const bump = tx as FeeBumpTransaction;
    expect(bump.feeSource).toBe(signer.publicKey());
    expect(bump.signatures).toHaveLength(1);

    const inner = innerOf(bump);
    expect(inner.signatures).toHaveLength(1);
    expect(BigInt(inner.fee)).toBe(MAX_TX_FEE);
    const envelope = inner.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: { resourceFee: bigint } } } } };
    const declared = BigInt(envelope.v1.tx.ext.sorobanData.resourceFee);
    expect(declared).toBe(rent + rent / 10n);
    // The bump covers the declared resource fee plus inclusion for both operations.
    expect(BigInt(bump.fee)).toBeGreaterThanOrEqual(declared + 2_000n);

    // It survives the round trip the services make through the database.
    const again = TransactionBuilder.fromXDR(bump.toXDR(), Networks.TESTNET);
    expect(again).toBeInstanceOf(FeeBumpTransaction);
    expect(Buffer.from(again.hash()).equals(Buffer.from(bump.hash()))).toBe(true);
  });

  it("marks an over-cap transaction as needing a fee bump before anyone signs it", () => {
    const small = assembleForNetwork(raw(), simulation(5_000_000n), Networks.TESTNET);
    expect(small.needsFeeBump).toBe(false);
    expect(needsFeeBump(small.tx)).toBe(false);
    const big = assembleForNetwork(raw(), simulation(7_000_000_000n), Networks.TESTNET);
    expect(big.needsFeeBump).toBe(true);
    expect(big.tx.signatures).toHaveLength(0);
    expect(needsFeeBump(TransactionBuilder.fromXDR(big.tx.toXDR(), Networks.TESTNET) as Transaction)).toBe(true);
  });
});
