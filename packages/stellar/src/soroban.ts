import { createHash, randomBytes } from "node:crypto";
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE } from "./network.js";
import { innerOf, signForNetwork } from "./fee-bump.js";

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
  const toSend = signForNetwork(raw, simulation, signer, NETWORK_PASSPHRASE);
  const resources = report(innerOf(toSend), simulation.transactionData.build());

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
