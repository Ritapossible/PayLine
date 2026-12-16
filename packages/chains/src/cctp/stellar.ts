import { Contract, Keypair, Networks, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { hexToBytes } from "./bytes.js";
import { STELLAR_TESTNET } from "./constants.js";

/**
 * The receive side on Stellar: Circle's CctpForwarder `mint_and_forward(message: Bytes, attestation: Bytes)`
 * (https://developers.circle.com/cctp/references/stellar-contracts). In one atomic call it checks the
 * attestation, mints USDC to itself through the MessageTransmitter and sends it to the forwardRecipient in
 * the hook data. PayLine's relayer only pays the network fee: it holds XLM, never USDC, and cannot change
 * where the USDC goes.
 */
export interface PreparedReceive {
  readonly hash: string;
  readonly envelope: string;
  /** The transaction cannot land after this time, so a new one may be built. */
  readonly validUntil: Date;
}

export type ReceiveStatus =
  | { readonly state: "success"; readonly ledger: number }
  | { readonly state: "failed"; readonly detail: string }
  | { readonly state: "not_found" };

export interface StellarReceiver {
  prepare(message: string, attestation: string): Promise<PreparedReceive>;
  send(envelope: string): Promise<void>;
  status(hash: string): Promise<ReceiveStatus>;
}

/** Simulation refused mint_and_forward (for example the nonce was already used, or the attestation is bad). */
export class ReceiveRefused extends Error {
  override readonly name = "ReceiveRefused";
}

export class ReceiverUnavailable extends Error {
  override readonly name = "ReceiverUnavailable";
}

export function mintAndForwardArgs(message: string, attestation: string): [xdr.ScVal, xdr.ScVal] {
  return [xdr.ScVal.scvBytes(Buffer.from(hexToBytes(message))), xdr.ScVal.scvBytes(Buffer.from(hexToBytes(attestation)))];
}

export class RpcStellarReceiver implements StellarReceiver {
  readonly #server: rpc.Server;
  readonly #relayer: Keypair;
  readonly #forwarder: string;
  readonly #timeoutSeconds: number;

  constructor(options: { rpcUrl: string; relayer: Keypair; forwarder?: string; timeoutSeconds?: number }) {
    this.#server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
    this.#relayer = options.relayer;
    this.#forwarder = options.forwarder ?? STELLAR_TESTNET.cctpForwarder;
    this.#timeoutSeconds = options.timeoutSeconds ?? 120;
  }

  async prepare(message: string, attestation: string): Promise<PreparedReceive> {
    let account;
    try {
      account = await this.#server.getAccount(this.#relayer.publicKey());
    } catch (error) {
      throw new ReceiverUnavailable(`cannot load the relayer account: ${error instanceof Error ? error.message : String(error)}`);
    }
    const tx = new TransactionBuilder(account, { fee: "10000000", networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(this.#forwarder).call("mint_and_forward", ...mintAndForwardArgs(message, attestation)))
      .setTimeout(this.#timeoutSeconds)
      .build();
    let prepared;
    try {
      prepared = await this.#server.prepareTransaction(tx);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      // A network error is retried; a simulation error is the contract saying no.
      if (/fetch failed|ECONN|timeout|ETIMEDOUT|503|502/i.test(text)) throw new ReceiverUnavailable(text);
      throw new ReceiveRefused(text.slice(0, 500));
    }
    prepared.sign(this.#relayer);
    const maxTime = Number(prepared.timeBounds?.maxTime ?? 0);
    return {
      hash: Buffer.from(prepared.hash()).toString("hex"),
      envelope: prepared.toXDR(),
      validUntil: new Date(maxTime > 0 ? maxTime * 1000 : Date.now() + this.#timeoutSeconds * 1000),
    };
  }

  async send(envelope: string): Promise<void> {
    const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
    let sent;
    try {
      sent = await this.#server.sendTransaction(tx);
    } catch (error) {
      throw new ReceiverUnavailable(error instanceof Error ? error.message : String(error));
    }
    if (sent.status === "ERROR") throw new ReceiveRefused(`Stellar refused the receive transaction: ${sent.errorResult?.result.type ?? "error"}`);
    if (sent.status === "TRY_AGAIN_LATER") throw new ReceiverUnavailable("Stellar RPC asked to try again later");
  }

  async status(hash: string): Promise<ReceiveStatus> {
    let got;
    try {
      got = await this.#server.getTransaction(hash);
    } catch (error) {
      throw new ReceiverUnavailable(error instanceof Error ? error.message : String(error));
    }
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return { state: "success", ledger: got.ledger };
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) return { state: "failed", detail: `transaction failed in ledger ${got.ledger}` };
    return { state: "not_found" };
  }
}
