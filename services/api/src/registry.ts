// The payline_registry contract as the API sees it: reads by simulation, and
// unsigned transactions built for the signer who must sign them. The API holds
// no key that can sign for the treasury, the admin or any payee owner, so
// nothing here can move money or change a destination on its own.
import { Account, BASE_FEE, Contract, FeeBumpTransaction, Networks, TransactionBuilder, rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { RegistryError, registryErrorCode, scv } from "@payline/stellar";
import { ChainUnavailable } from "./chain-receipts.js";

/** The all-zero account the Stellar SDK uses for read-only simulations. It never signs. */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const FEE = (BigInt(BASE_FEE) * 10n).toString();

export interface RegistryConfig {
  readonly admin: string;
  readonly treasury: string;
  /** The USDC Stellar Asset Contract. */
  readonly token: string;
  readonly anchor: string;
  readonly settler: string;
  readonly feeTo: string;
  readonly feeBps: number;
}

export interface ChainPayee {
  readonly id: number;
  readonly owner: string;
  readonly kind: "human" | "agent";
  readonly agent: string | null;
  readonly accepted: boolean;
  readonly active: boolean;
}

export interface ChainDestination {
  readonly nairaBps: number;
  readonly usdcWallet: string;
  /** 64 lowercase hex characters. */
  readonly bankRef: string;
}

export interface PreparedTransaction {
  /** Unsigned, simulated and assembled: ready for the source account to sign. */
  readonly xdr: string;
  readonly hash: string;
  readonly maxTime: Date;
}

export type SubmitResult =
  | { readonly status: "success"; readonly hash: string; readonly ledger: number; readonly returnValue: unknown }
  | { readonly status: "failed"; readonly hash: string; readonly error: string; readonly contractError: number | null }
  | { readonly status: "pending"; readonly hash: string };

/** Simulation refused a call; `code` is the contract's error number when it gave one. */
export class ContractRefused extends Error {
  override readonly name = "ContractRefused";
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

export interface PrepareInput {
  readonly source: string;
  readonly method: string;
  readonly args: xdr.ScVal[];
  readonly maxTime: Date;
  readonly sequenceOffset?: number;
}

export interface Registry {
  config(): Promise<RegistryConfig>;
  payee(id: number): Promise<ChainPayee | null>;
  destination(id: number): Promise<ChainDestination | null>;
  /** USDC held by `address`, read from the token contract. */
  balance(address: string): Promise<bigint>;
  /**
   * Builds and simulates one contract call with `source` as the transaction
   * source. Nothing is signed. `sequenceOffset` (default 0) builds the
   * transaction that follows that many others from the same source, so the
   * chunks of one run can be signed together and sent in order.
   */
  prepare(input: PrepareInput): Promise<PreparedTransaction>;
  /** Sends a signed envelope and waits briefly for the result. */
  submit(envelope: string): Promise<SubmitResult>;
  /** Where a transaction stands now; `pending` when the network has not seen it (yet). */
  status(hash: string): Promise<SubmitResult>;
}

const toBool = (v: unknown): boolean => v === true;
const toStr = (v: unknown, field: string): string => {
  if (typeof v === "string" && v.length > 0) return v;
  throw new Error(`registry field ${field} is missing`);
};
const toInt = (v: unknown, field: string): number => {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "bigint") return Number(v);
  throw new Error(`registry field ${field} is not an integer`);
};
const toHex = (v: unknown, field: string): string => {
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  throw new Error(`registry field ${field} is not bytes`);
};

export function decodeConfig(native: unknown): RegistryConfig {
  const c = native as Record<string, unknown>;
  return {
    admin: toStr(c["admin"], "admin"),
    treasury: toStr(c["treasury"], "treasury"),
    token: toStr(c["token"], "token"),
    anchor: toStr(c["anchor"], "anchor"),
    settler: toStr(c["settler"], "settler"),
    feeTo: toStr(c["fee_to"], "fee_to"),
    feeBps: toInt(c["fee_bps"], "fee_bps"),
  };
}

export function decodePayee(native: unknown): ChainPayee {
  const p = native as Record<string, unknown>;
  const agent = p["agent"];
  return {
    id: toInt(p["id"], "id"),
    owner: toStr(p["owner"], "owner"),
    kind: toInt(p["kind"], "kind") === 1 ? "agent" : "human",
    agent: typeof agent === "string" ? agent : null,
    accepted: toBool(p["accepted"]),
    active: toBool(p["active"]),
  };
}

export function decodeDestination(native: unknown): ChainDestination {
  const d = native as Record<string, unknown>;
  return { nairaBps: toInt(d["naira_bps"], "naira_bps"), usdcWallet: toStr(d["usdc_wallet"], "usdc_wallet"), bankRef: toHex(d["bank_ref"], "bank_ref") };
}

export interface RpcRegistryOptions {
  readonly rpcUrl: string;
  readonly contractId: string;
  readonly networkPassphrase?: string;
}

export class RpcRegistry implements Registry {
  readonly #server: rpc.Server;
  readonly #contractId: string;
  readonly #passphrase: string;
  #config: Promise<RegistryConfig> | undefined;

  constructor(options: RpcRegistryOptions) {
    this.#server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
    this.#contractId = options.contractId;
    this.#passphrase = options.networkPassphrase ?? Networks.TESTNET;
  }

  /** Fixed when the contract was constructed, so one successful read is kept. */
  config(): Promise<RegistryConfig> {
    this.#config ??= this.#read(this.#contractId, "config", []).then(decodeConfig);
    this.#config.catch(() => {
      this.#config = undefined;
    });
    return this.#config;
  }

  async payee(id: number): Promise<ChainPayee | null> {
    try {
      return decodePayee(await this.#read(this.#contractId, "payee", [scv.u32(id)]));
    } catch (error) {
      if (error instanceof ContractRefused && error.code === RegistryError.PayeeNotFound) return null;
      throw error;
    }
  }

  async destination(id: number): Promise<ChainDestination | null> {
    try {
      return decodeDestination(await this.#read(this.#contractId, "destination", [scv.u32(id)]));
    } catch (error) {
      if (error instanceof ContractRefused && (error.code === RegistryError.PayeeNotAccepted || error.code === RegistryError.PayeeNotFound)) return null;
      throw error;
    }
  }

  async balance(address: string): Promise<bigint> {
    const { token } = await this.config();
    const value = await this.#read(token, "balance", [scv.address(address)]);
    if (typeof value !== "bigint") throw new Error("token balance is not an integer");
    return value;
  }

  async prepare(input: PrepareInput): Promise<PreparedTransaction> {
    let account: Account;
    try {
      const loaded = await this.#server.getAccount(input.source);
      account = new Account(input.source, (BigInt(loaded.sequenceNumber()) + BigInt(input.sequenceOffset ?? 0)).toString());
    } catch (error) {
      throw new ChainUnavailable(`could not load ${input.source} from Soroban RPC: ${(error as Error).message}`);
    }
    const raw = new TransactionBuilder(account, { fee: FEE, networkPassphrase: this.#passphrase })
      .addOperation(new Contract(this.#contractId).call(input.method, ...input.args))
      .setTimebounds(0, Math.floor(input.maxTime.getTime() / 1000))
      .build();
    const simulation = await this.#simulate(raw);
    if (rpc.Api.isSimulationError(simulation)) throw new ContractRefused(simulation.error, registryErrorCode(simulation.error));
    const prepared = rpc.assembleTransaction(raw, simulation).build();
    return { xdr: prepared.toXDR(), hash: Buffer.from(prepared.hash()).toString("hex"), maxTime: input.maxTime };
  }

  async submit(envelope: string): Promise<SubmitResult> {
    const tx = TransactionBuilder.fromXDR(envelope, this.#passphrase);
    if (tx instanceof FeeBumpTransaction) throw new Error("fee bump transactions are not accepted");
    const hash = Buffer.from(tx.hash()).toString("hex");
    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.#server.sendTransaction(tx);
    } catch (error) {
      throw new ChainUnavailable(`Soroban RPC refused the connection: ${(error as Error).message}`);
    }
    if (sent.status === "TRY_AGAIN_LATER") throw new ChainUnavailable("the network is busy; try again");
    if (sent.status === "ERROR") {
      const code = sent.errorResult?.result.type ?? "unknown";
      return { status: "failed", hash, error: `rejected before it ran: ${code}`, contractError: null };
    }
    const final = await this.#server.pollTransaction(hash, { attempts: 20, sleepStrategy: () => 1_000 });
    return this.#outcome(hash, final, tx);
  }

  async status(hash: string): Promise<SubmitResult> {
    try {
      return await this.#outcome(hash, await this.#server.getTransaction(hash));
    } catch (error) {
      throw new ChainUnavailable(`Soroban RPC: ${(error as Error).message}`);
    }
  }

  async #outcome(hash: string, result: rpc.Api.GetTransactionResponse, tx?: Parameters<rpc.Server["simulateTransaction"]>[0]): Promise<SubmitResult> {
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { status: "success", hash, ledger: result.ledger, returnValue: result.returnValue ? scValToNative(result.returnValue) : null };
    }
    if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { status: "pending", hash };
    // Failed on-chain. Simulating the same call again usually names the contract error (a destination changed, say).
    let contractError: number | null = null;
    let error = "failed on-chain";
    if (tx) {
      const again = await this.#simulate(tx).catch(() => null);
      if (again && rpc.Api.isSimulationError(again)) {
        contractError = registryErrorCode(again.error);
        error = `failed on-chain: ${again.error.split("\n")[0] ?? again.error}`;
      }
    }
    return { status: "failed", hash, error, contractError };
  }

  async #read(contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: BASE_FEE, networkPassphrase: this.#passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const simulation = await this.#simulate(tx);
    if (rpc.Api.isSimulationError(simulation)) throw new ContractRefused(simulation.error, registryErrorCode(simulation.error));
    const value = simulation.result?.retval;
    return value === undefined ? undefined : scValToNative(value);
  }

  async #simulate(tx: Parameters<rpc.Server["simulateTransaction"]>[0]): Promise<rpc.Api.SimulateTransactionResponse> {
    try {
      return await this.#server.simulateTransaction(tx);
    } catch (error) {
      throw new ChainUnavailable(`Soroban RPC did not answer: ${(error as Error).message}`);
    }
  }
}
