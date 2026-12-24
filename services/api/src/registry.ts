// The payline_registry contract as the API sees it: reads by simulation, and
// unsigned transactions built for the signer who must sign them. The API holds
// no key that can sign for the treasury, the admin or any payee owner, so
// nothing here can move money or change a destination on its own.
import { Account, Asset, BASE_FEE, Contract, FeeBumpTransaction, Networks, Operation, StrKey, TransactionBuilder, rpc, scValToNative, type Keypair, type Transaction, xdr } from "@stellar/stellar-sdk";
import { FeeAboveLimit, RegistryError, assembleForNetwork, authEntryAddress, innerOf, signForNetwork, deployTreasuryAccount, parseTreasuryConfig, registryErrorCode, scv, withAuthSignature, type TreasuryRules } from "@payline/stellar";
import { ChainUnavailable, NetworkFeeTooHigh } from "./chain-receipts.js";

/** The all-zero account the Stellar SDK uses for read-only simulations. It never signs. */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const FEE = (BigInt(BASE_FEE) * 10n).toString();
/** Ledgers close about every 5 seconds; a passkey signature outlives the transaction's time window by this many. */
const LEDGER_MS = 5_000;
const AUTH_MARGIN_LEDGERS = 12;
/** The most the relayer pays in resource fees for one call a contract account signed, unless configured (stroops; 2 XLM). */
const DEFAULT_MAX_SPONSORED_RESOURCE_FEE = 20_000_000n;

export interface RegistryConfig {
  /** The operator: may only require bank proofs. Payees and payroll belong to each employer. */
  readonly admin: string;
  /** The USDC Stellar Asset Contract. */
  readonly token: string;
  readonly anchor: string;
  readonly settler: string;
  readonly feeTo: string;
  readonly feeBps: number;
}

export interface ChainPayee {
  readonly id: number;
  /** The business that invited and pays this payee: the only account that can run payroll for them. */
  readonly employer: string;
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
  | { readonly status: "failed"; readonly hash: string; readonly error: string; readonly contractError: number | null; readonly code?: string }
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
  /**
   * Who signs: a G... account signs the whole transaction; a C... contract
   * account (a passkey wallet) signs only its authorization entries, and the
   * relayer becomes the transaction's source and pays the fee.
   */
  readonly source: string;
  /** The contract to call; the registry unless set (a passkey wallet's own settings). */
  readonly contractId?: string;
  readonly method: string;
  readonly args: xdr.ScVal[];
  readonly maxTime: Date;
  readonly sequenceOffset?: number;
}

/** What one address holds on testnet, in 7-decimal units; null when it can't hold that asset yet (no account, or no USDC trustline). */
export interface Holdings {
  readonly usdc: bigint | null;
  readonly xlm: bigint | null;
}

export interface Registry {
  /** The payline_registry contract this API runs on. */
  readonly contractId: string;
  config(): Promise<RegistryConfig>;
  /** The wallet's owner signer, as `treasury_config()` returns it. */
  walletOwner(contractId: string): Promise<xdr.ScVal>;
  /** USDC and XLM an address holds, read from their Stellar Asset Contracts. */
  holdings(address: string): Promise<Holdings>;
  /**
   * The bank-proof contract the registry requires before a bank payout counts
   * as paid, or null when it requires none. Only the current payline_registry
   * has this read, so it also tells an older deployment apart.
   */
  bankProof(): Promise<string | null>;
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
  /**
   * Sends a call that a contract account authorized: `auth` is the prepared
   * transaction's authorization entries, signed. The relayer builds a new
   * transaction around them, simulates it with the signatures (so the fee
   * covers the account's own checks), signs it as fee payer and sends it.
   * `onBuilt` runs before anything is sent, so the new hash can be stored.
   */
  sponsor(prepared: string, auth: readonly xdr.SorobanAuthorizationEntry[], onBuilt: (built: { hash: string; envelope: string }) => Promise<void>): Promise<SubmitResult>;
}

export interface WalletSettings {
  /** USDC stroops (7 decimals) the wallet may send per window. */
  readonly spendingLimit: bigint;
  readonly periodLedgers: number;
}

/** Deploys and reads passkey wallets (treasury smart accounts). */
export interface WalletChain {
  /** Deploys one wallet from the uploaded code and returns its address. */
  /** Deploys a passkey wallet, the relayer paying at most `maxFeeStroops` (refused before sending above it). */
  deployWallet(accountWasmHash: string, constructorArgs: xdr.ScVal[], maxFeeStroops: bigint): Promise<{ contractId: string; hash: string }>;
  walletRules(contractId: string): Promise<TreasuryRules>;
  walletSettings(contractId: string): Promise<WalletSettings>;
  /** The wallet's owner signer, as `treasury_config()` returns it. */
  walletOwner(contractId: string): Promise<xdr.ScVal>;
  /** The id of the wallet's newest rule for calls on `target`, or null when it has none. */
  walletRuleFor(contractId: string, target: string): Promise<number | null>;
}

/** What a deployment of payline_registry older than this API is told to do. */
export const SINGLE_EMPLOYER_MESSAGE =
  "this PAYLINE_CONTRACT_ID is a single-employer payline_registry (its config names one treasury, and its invite_payee and run_payroll take no employer); redeploy with pnpm deploy:registry and set the new ID (DEPLOY.md, Before hosting this version)";

export const OLD_REGISTRY_MESSAGE =
  "this PAYLINE_CONTRACT_ID is an older payline_registry (it has no bank_proof read, and its run_payroll takes legs without expected_usdc_wallet); redeploy with pnpm deploy:registry and set the new ID (DEPLOY.md, Before hosting this version)";

/**
 * Checks at start that PAYLINE_CONTRACT_ID is the payline_registry this API
 * was built for. Throws when the contract refuses a read only the current
 * registry has. When Soroban RPC does not answer, logs and returns: the API
 * starts and serves while a dependency is down, and payroll calls answer
 * chain_unavailable meanwhile.
 */
export async function requireCurrentRegistry(registry: Pick<Registry, "bankProof" | "config">, log: (message: string) => void): Promise<void> {
  try {
    await registry.bankProof();
    await registry.config();
  } catch (error) {
    if (error instanceof ContractRefused) throw new Error(`refusing to start: ${OLD_REGISTRY_MESSAGE}`);
    if (error instanceof SingleEmployerRegistry) throw new Error(`refusing to start: ${SINGLE_EMPLOYER_MESSAGE}`);
    log(`could not check payline_registry at start (${error instanceof Error ? error.message : String(error)}); carrying on`);
  }
}

/** Every entry must be address credentials (V1 or protocol 30's V2) for `account`; anything else is refused before it is signed. */
export function onlyAccountAuth(entries: readonly xdr.SorobanAuthorizationEntry[], account: string): void {
  if (entries.length === 0) throw new ContractRefused(`the call needs no authorization from ${account}`, null);
  for (const e of entries) {
    let address: string | null;
    try {
      address = authEntryAddress(e);
    } catch {
      address = null; // credentials Payline never builds (with delegates)
    }
    if (address !== account) {
      throw new ContractRefused(`the call needs authorization from someone other than ${account}`, null);
    }
  }
}

/** The entry with its signature set to void and its expiry kept (same credentials form): what was prepared, unsigned. */
export function unsignedEntry(e: xdr.SorobanAuthorizationEntry, expirationLedger?: number): xdr.SorobanAuthorizationEntry {
  if (e.credentials.type === "sorobanCredentialsSourceAccount") return e;
  return withAuthSignature(e, {
    signature: xdr.ScVal.scvVoid(),
    ...(expirationLedger === undefined ? {} : { signatureExpirationLedger: expirationLedger }),
  });
}

/** The authorization entries inside a prepared transaction's one contract call. */
export function preparedAuth(envelope: string, passphrase: string): { func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[]; maxTime: number } {
  const tx = TransactionBuilder.fromXDR(envelope, passphrase);
  if (tx instanceof FeeBumpTransaction) throw new Error("fee bump transactions are not accepted");
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction") throw new Error("expected one contract call");
  return { func: op.func, auth: op.auth ?? [], maxTime: Number(tx.timeBounds?.maxTime ?? 0) };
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

/** A registry from before every business could run payroll: its config names one treasury. */
export class SingleEmployerRegistry extends Error {}

export function decodeConfig(native: unknown): RegistryConfig {
  const c = native as Record<string, unknown>;
  if ("treasury" in c) throw new SingleEmployerRegistry("payline_registry config has a single treasury");
  return {
    admin: toStr(c["admin"], "admin"),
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
    employer: toStr(p["employer"], "employer"),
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
  /**
   * Pays the fee for calls that passkey wallets sign, and deploys them. Holds
   * XLM only; it is no signer on any wallet. Without it, contract accounts
   * cannot be prepared for.
   */
  readonly relayer?: Keypair;
  /**
   * Runs `work` while no other copy of the API is sending from the relayer (a
   * Postgres advisory lock), so two copies never take the same sequence
   * number. Without it, sends are serialised in this process only.
   */
  readonly relayerLock?: <T>(work: () => Promise<T>) => Promise<T>;
  /** The most the relayer pays in resource fees for one call a passkey wallet signed, in stroops. Default 2 XLM. */
  readonly relayerMaxFeeStroops?: bigint;
}

export class RpcRegistry implements Registry, WalletChain {
  readonly #server: rpc.Server;
  readonly #contractId: string;
  get contractId(): string {
    return this.#contractId;
  }
  readonly #passphrase: string;
  readonly #relayer: Keypair | undefined;
  readonly #relayerLock: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
  readonly #relayerMaxFee: bigint;
  /** The relayer sends one transaction at a time, so two never take the same sequence number. */
  #relayerQueue: Promise<unknown> = Promise.resolve();
  #config: Promise<RegistryConfig> | undefined;

  constructor(options: RpcRegistryOptions) {
    this.#server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
    this.#contractId = options.contractId;
    this.#passphrase = options.networkPassphrase ?? Networks.TESTNET;
    this.#relayer = options.relayer;
    this.#relayerLock = options.relayerLock;
    this.#relayerMaxFee = options.relayerMaxFeeStroops ?? DEFAULT_MAX_SPONSORED_RESOURCE_FEE;
  }

  #relayerKey(): Keypair {
    if (!this.#relayer) throw new Error("passkey wallets are off: PASSKEY_RELAYER_SECRET is not set");
    return this.#relayer;
  }

  /** One relayer send at a time: in this process (a queue), and across copies (relayerLock). */
  #alone<T>(work: () => Promise<T>): Promise<T> {
    const lock = this.#relayerLock;
    const locked = lock ? () => lock(work) : work;
    const run = this.#relayerQueue.then(locked, locked);
    this.#relayerQueue = run.catch(() => undefined);
    return run;
  }

  /** Fixed when the contract was constructed, so one successful read is kept. */
  config(): Promise<RegistryConfig> {
    this.#config ??= this.#read(this.#contractId, "config", []).then(decodeConfig);
    this.#config.catch(() => {
      this.#config = undefined;
    });
    return this.#config;
  }

  async bankProof(): Promise<string | null> {
    const value = await this.#read(this.#contractId, "bank_proof", []);
    return typeof value === "string" ? value : null;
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

  async holdings(address: string): Promise<Holdings> {
    const { token } = await this.config();
    const read = async (contractId: string): Promise<bigint | null> => {
      try {
        const value = await this.#read(contractId, "balance", [scv.address(address)]);
        return typeof value === "bigint" ? value : null;
      } catch (error) {
        // An account that doesn't exist yet, or a G account with no USDC trustline, can't hold the asset.
        if (error instanceof ContractRefused) return null;
        throw error;
      }
    };
    const [usdc, xlm] = await Promise.all([read(token), read(Asset.native().contractId(this.#passphrase))]);
    return { usdc, xlm };
  }

  async prepare(input: PrepareInput): Promise<PreparedTransaction> {
    const byContract = StrKey.isValidContract(input.source);
    const source = byContract ? this.#relayerKey().publicKey() : input.source;
    let account: Account;
    try {
      const loaded = await this.#server.getAccount(source);
      account = new Account(source, (BigInt(loaded.sequenceNumber()) + BigInt(input.sequenceOffset ?? 0)).toString());
    } catch (error) {
      throw new ChainUnavailable(`could not load ${source} from Soroban RPC: ${(error as Error).message}`);
    }
    const build = (op: xdr.Operation) =>
      new TransactionBuilder(new Account(account.accountId(), account.sequenceNumber()), { fee: FEE, networkPassphrase: this.#passphrase })
        .addOperation(op)
        .setTimebounds(0, Math.floor(input.maxTime.getTime() / 1000))
        .build();
    const call = new Contract(input.contractId ?? this.#contractId).call(input.method, ...input.args);
    const raw = build(call);
    const simulation = await this.#simulate(raw);
    if (rpc.Api.isSimulationError(simulation)) throw new ContractRefused(simulation.error, registryErrorCode(simulation.error));
    if (!byContract) {
      // Storage rent on testnet can rise past what a plain transaction may carry. Then the
      // signer signs this transaction and pays for it in a fee bump of its own (see the API docs).
      const { tx: prepared } = assembleForNetwork(raw, simulation, this.#passphrase);
      return { xdr: prepared.toXDR(), hash: Buffer.from(prepared.hash()).toString("hex"), maxTime: input.maxTime };
    }
    // The relayer pays a passkey wallet's fees, up to its own limit per call: refuse before the wallet signs.
    const total = BigInt(FEE) + BigInt(simulation.minResourceFee);
    if (BigInt(simulation.minResourceFee) > this.#relayerMaxFee) throw new NetworkFeeTooHigh(total);
    // A passkey wallet signs only its authorization entries. They must all be the
    // wallet's, and stay valid a little past the transaction's time window.
    const entries = simulation.result?.auth ?? [];
    onlyAccountAuth(entries, input.source);
    let latest: number;
    try {
      latest = (await this.#server.getLatestLedger()).sequence;
    } catch (error) {
      throw new ChainUnavailable(`Soroban RPC: ${(error as Error).message}`);
    }
    const expiration = latest + Math.ceil(Math.max(0, input.maxTime.getTime() - Date.now()) / LEDGER_MS) + AUTH_MARGIN_LEDGERS;
    const body = call.body;
    if (body.type !== "invokeHostFunction") throw new Error("expected a contract call");
    const withAuth = Operation.invokeHostFunction({ func: body.invokeHostFunctionOp.hostFunction, auth: entries.map((e) => unsignedEntry(e, expiration)) });
    const prepared = rpc.assembleTransaction(build(withAuth), simulation).build();
    return { xdr: prepared.toXDR(), hash: Buffer.from(prepared.hash()).toString("hex"), maxTime: input.maxTime };
  }

  sponsor(prepared: string, auth: readonly xdr.SorobanAuthorizationEntry[], onBuilt: (built: { hash: string; envelope: string }) => Promise<void>): Promise<SubmitResult> {
    const relayer = this.#relayerKey();
    const { func, maxTime } = preparedAuth(prepared, this.#passphrase);
    // Only loading the sequence number, building and sending need the relayer to itself; waiting for the result does not.
    const sent = this.#alone(async (): Promise<SubmitResult | { hash: string; tx: Transaction }> => {
      let loaded: Account;
      try {
        loaded = await this.#server.getAccount(relayer.publicKey());
      } catch (error) {
        throw new ChainUnavailable(`could not load the relayer from Soroban RPC: ${(error as Error).message}`);
      }
      const raw = new TransactionBuilder(loaded, { fee: FEE, networkPassphrase: this.#passphrase })
        .addOperation(Operation.invokeHostFunction({ func, auth: [...auth] }))
        .setTimebounds(0, maxTime)
        .build();
      // With signatures in place the simulation runs the account's checks for real.
      const simulation = await this.#simulate(raw);
      const hash = Buffer.from(raw.hash()).toString("hex");
      if (rpc.Api.isSimulationError(simulation)) {
        return { status: "failed", hash, error: `refused before sending: ${simulation.error.split("\n")[0] ?? simulation.error}`, contractError: registryErrorCode(simulation.error) };
      }
      if (BigInt(simulation.minResourceFee) > this.#relayerMaxFee) {
        return {
          status: "failed",
          hash,
          error: `refused before sending: the network fee ${simulation.minResourceFee} stroops is above the relayer's limit of ${this.#relayerMaxFee}`,
          contractError: null,
          code: "network_fee_too_high",
        };
      }
      // Above a plain transaction's fee cap it goes out in a fee bump the relayer pays.
      const tx = signForNetwork(raw, simulation, relayer, this.#passphrase);
      const envelope = tx.toXDR();
      await onBuilt({ hash: Buffer.from(tx.hash()).toString("hex"), envelope });
      return this.#send(tx);
    });
    return sent.then((s) => ("status" in s ? s : this.#poll(s.hash, s.tx)));
  }

  deployWallet(accountWasmHash: string, constructorArgs: xdr.ScVal[], maxFeeStroops: bigint): Promise<{ contractId: string; hash: string }> {
    const relayer = this.#relayerKey();
    return this.#alone(async () => {
      try {
        return await deployTreasuryAccount({ server: this.#server, networkPassphrase: this.#passphrase, feePayer: relayer, accountWasmHash, constructorArgs, maxFeeStroops });
      } catch (error) {
        if (error instanceof FeeAboveLimit) throw new NetworkFeeTooHigh(error.feeStroops);
        throw new ChainUnavailable(`deploying the passkey wallet failed: ${(error as Error).message}`);
      }
    });
  }

  async walletRules(contractId: string): Promise<TreasuryRules> {
    return parseTreasuryConfig(contractId, await this.#value(contractId, "treasury_config"));
  }

  async walletOwner(contractId: string): Promise<xdr.ScVal> {
    const config = await this.#value(contractId, "treasury_config");
    if (config.type !== "scvMap") throw new Error("treasury_config is not a map");
    const owner = (config.map ?? []).find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "owner");
    if (!owner) throw new Error("treasury_config has no owner");
    return owner.val;
  }

  async walletRuleFor(contractId: string, target: string): Promise<number | null> {
    const rules = await this.walletRules(contractId);
    let found: number | null = rules.registry === target ? rules.payrollRule : null;
    // Rules made after deployment come after the three the constructor made (ids 0 to 2). Ids are
    // never reused; stop after a few in a row that don't exist.
    let missing = 0;
    for (let id = 3; id < 32 && missing < 3; id++) {
      let value: xdr.ScVal | undefined;
      try {
        value = await this.#readRaw(contractId, "get_context_rule", [xdr.ScVal.scvU32(id)]);
      } catch (error) {
        if (!(error instanceof ContractRefused)) throw error;
        missing++; // removed, or not made yet
        continue;
      }
      missing = 0;
      const t = value ? (scValToNative(value) as { context_type?: unknown }).context_type : undefined;
      if (Array.isArray(t) && t[0] === "CallContract" && t[1] === target) found = id;
    }
    return found;
  }

  async walletSettings(contractId: string): Promise<WalletSettings> {
    const data = scValToNative(await this.#value(contractId, "treasury_limit")) as Record<string, unknown>;
    const limit = data["spending_limit"];
    const period = data["period_ledgers"];
    if (typeof limit !== "bigint" || typeof period !== "number") throw new Error("treasury_limit returned an unexpected shape");
    return { spendingLimit: limit, periodLedgers: period };
  }

  async submit(envelope: string): Promise<SubmitResult> {
    const tx = TransactionBuilder.fromXDR(envelope, this.#passphrase);
    // A fee bump is accepted only when its own transaction's source pays for it (checked by PayrollService).
    if (tx instanceof FeeBumpTransaction && tx.feeSource !== tx.innerTransaction.source) throw new Error("a fee bump must be paid by its transaction's own source");
    const sent = await this.#send(tx);
    return "status" in sent ? sent : this.#poll(sent.hash, sent.tx);
  }

  /** Sends a transaction; a refusal before it ran is the result, otherwise its hash to wait for. */
  async #send(signed: Transaction | FeeBumpTransaction): Promise<SubmitResult | { hash: string; tx: Transaction }> {
    const tx = innerOf(signed);
    // The network knows a fee bump by its own hash; the inner transaction is what is simulated again.
    const hash = Buffer.from(signed.hash()).toString("hex");
    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.#server.sendTransaction(signed);
    } catch (error) {
      throw new ChainUnavailable(`Soroban RPC refused the connection: ${(error as Error).message}`);
    }
    if (sent.status === "TRY_AGAIN_LATER") throw new ChainUnavailable("the network is busy; try again");
    if (sent.status === "ERROR") {
      const code = sent.errorResult?.result.type ?? "unknown";
      return { status: "failed", hash, error: `rejected before it ran: ${code}`, contractError: null };
    }
    return { hash, tx };
  }

  async #poll(hash: string, tx: Transaction): Promise<SubmitResult> {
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
    const value = await this.#readRaw(contractId, method, args);
    return value === undefined ? undefined : scValToNative(value);
  }

  async #value(contractId: string, method: string): Promise<xdr.ScVal> {
    const value = await this.#readRaw(contractId, method, []);
    if (value === undefined) throw new Error(`${method} returned nothing`);
    return value;
  }

  async #readRaw(contractId: string, method: string, args: xdr.ScVal[]): Promise<xdr.ScVal | undefined> {
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: BASE_FEE, networkPassphrase: this.#passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const simulation = await this.#simulate(tx);
    if (rpc.Api.isSimulationError(simulation)) throw new ContractRefused(simulation.error, registryErrorCode(simulation.error));
    return simulation.result?.retval;
  }

  async #simulate(tx: Parameters<rpc.Server["simulateTransaction"]>[0]): Promise<rpc.Api.SimulateTransactionResponse> {
    try {
      return await this.#server.simulateTransaction(tx);
    } catch (error) {
      throw new ChainUnavailable(`Soroban RPC did not answer: ${(error as Error).message}`);
    }
  }
}
