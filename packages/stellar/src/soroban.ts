import { createHash, randomBytes } from "node:crypto";
import {
  Address,
  BASE_FEE,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "./network.js";

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const server = new rpc.Server(RPC_URL);

export interface InvokeOutcome {
  readonly hash: string;
  readonly returnValue: xdr.ScVal | undefined;
  readonly resources: ResourceReport;
}

export interface ResourceReport {
  readonly instructions: number;
  readonly diskReadBytes: number;
  readonly writeBytes: number;
  readonly readOnlyEntries: number;
  readonly readWriteEntries: number;
  readonly resourceFeeStroops: string;
  readonly txSizeBytes: number;
}

export class SimulationFailed extends Error {
  override readonly name = "SimulationFailed";
}

function report(tx: { toXDR(): string }, data: xdr.SorobanTransactionData): ResourceReport {
  const { resources, resourceFee } = data;
  return {
    instructions: resources.instructions,
    diskReadBytes: resources.diskReadBytes,
    writeBytes: resources.writeBytes,
    readOnlyEntries: resources.footprint.readOnly.length,
    readWriteEntries: resources.footprint.readWrite.length,
    resourceFeeStroops: resourceFee.toString(),
    txSizeBytes: Buffer.from(tx.toXDR(), "base64").length,
  };
}

/** The largest fee a plain Stellar transaction can carry (a uint32 of stroops). */
export const MAX_TX_FEE = 4_294_967_295n;

/**
 * A transaction whose rent is above MAX_TX_FEE, sent the only way the network
 * allows: the inner transaction declares the full resource fee and a fee-bump
 * envelope (an int64 fee) pays it. The signer pays its own fee bump. The SDK's
 * builder refuses such a fee, so the declared fee is set on the envelope.
 */
function overCap(raw: Transaction, data: xdr.SorobanTransactionData, resourceFee: bigint, signer: Keypair): FeeBumpTransaction {
  const declared = resourceFee + resourceFee / 10n; // 10% headroom; unused resource fee is refunded
  const placeholder = new SorobanDataBuilder(data).setResourceFee("0").build();
  const inner = TransactionBuilder.cloneFrom(raw, { fee: BASE_FEE, sorobanData: placeholder, networkPassphrase: NETWORK_PASSPHRASE }).build();
  const envelope = inner.toEnvelope() as unknown as { v1: { tx: { fee: number; ext: { sorobanData: { resourceFee: bigint } } } }; toXDR(format: "base64"): string };
  envelope.v1.tx.ext.sorobanData.resourceFee = declared;
  envelope.v1.tx.fee = Number(MAX_TX_FEE);
  const signedInner = new Transaction(envelope.toXDR("base64"), NETWORK_PASSPHRASE);
  signedInner.sign(signer);
  // The bump's fee is per operation, counting the inner one and the bump itself.
  const perOp = (declared + BigInt(BASE_FEE) * 2n + 1n) / 2n;
  const bump = TransactionBuilder.buildFeeBumpTransaction(signer, perOp.toString(), signedInner, NETWORK_PASSPHRASE);
  bump.sign(signer);
  return bump;
}

/** Simulates, prepares, signs and submits one Soroban operation, then waits for the result. */
export async function invoke(signer: Keypair, operation: xdr.Operation): Promise<InvokeOutcome> {
  const source = await server.getAccount(signer.publicKey());
  const raw = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(operation)
    .setTimeout(60)
    .build();

  const simulation = await server.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new SimulationFailed(simulation.error);
  }
  const data = simulation.transactionData.build();
  const resourceFee = BigInt(simulation.minResourceFee);
  let toSend: Transaction | FeeBumpTransaction;
  let resources: InvokeOutcome["resources"];
  if (resourceFee + BigInt(BASE_FEE) <= MAX_TX_FEE) {
    const prepared = rpc.assembleTransaction(raw, simulation).build();
    prepared.sign(signer);
    resources = report(prepared, data);
    toSend = prepared;
  } else {
    toSend = overCap(raw, data, resourceFee, signer);
    resources = report(toSend.innerTransaction, data);
  }

  const sent = await server.sendTransaction(toSend);
  if (sent.status === "ERROR") {
    throw new Error(`submission rejected: ${sent.errorResult?.result.toString() ?? "no error result"}`);
  }
  const final = await server.pollTransaction(sent.hash, {
    attempts: 30,
    sleepStrategy: () => 1_000,
  });
  if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`transaction ${sent.hash} ended as ${final.status}`);
  }
  return { hash: sent.hash, returnValue: final.returnValue, resources };
}

/** Uploads wasm unless the same code is already on chain. Returns its hash. */
export async function uploadWasm(signer: Keypair, wasm: Buffer): Promise<Buffer> {
  const wasmHash = createHash("sha256").update(wasm).digest();
  try {
    await invoke(signer, Operation.uploadContractWasm({ wasm }));
  } catch (error) {
    // Uploading identical code twice fails simulation; the hash is all we need.
    if (!(error instanceof SimulationFailed && /already|exist/i.test(error.message))) throw error;
  }
  return wasmHash;
}

/** Uploads wasm (if not already on-chain) and deploys a fresh instance. Returns the contract id. */
export async function deployWasm(
  signer: Keypair,
  wasm: Buffer,
  constructorArgs: xdr.ScVal[] = [],
): Promise<{ contractId: string; wasmHash: string; deployTx: string }> {
  const wasmHash = await uploadWasm(signer, wasm);
  const created = await invoke(
    signer,
    Operation.createCustomContract({
      address: Address.fromString(signer.publicKey()),
      wasmHash,
      salt: randomBytes(32),
      constructorArgs,
    }),
  );
  if (!created.returnValue) throw new Error("contract creation returned no address");
  return {
    contractId: Address.fromScVal(created.returnValue).toString(),
    wasmHash: wasmHash.toString("hex"),
    deployTx: created.hash,
  };
}

/** Simulates a read-only call and returns its decoded result. Nothing is submitted. */
export async function read(source: string, contractId: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const account = await server.getAccount(source);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(call(contractId, method, ...args))
    .setTimeout(30)
    .build();
  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) throw new SimulationFailed(simulation.error);
  const value = simulation.result?.retval;
  return value === undefined ? undefined : scValToNative(value);
}

export function call(contractId: string, method: string, ...args: xdr.ScVal[]): xdr.Operation {
  return new Contract(contractId).call(method, ...args);
}
