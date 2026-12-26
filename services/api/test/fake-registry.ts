// An in-memory payline_registry with the same rules the contract enforces for
// the calls the API prepares: real transactions are built, signed by the test
// with the right keypair, and refused unless the source account signed them.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { Account, Address, Asset, BASE_FEE, Contract, FeeBumpTransaction, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { RegistryError, assembleForNetwork, authDigest, needsFeeBump, entrySignaturePayload, ruleIdsFor, type TreasuryRules } from "@payline/stellar";
import { executedRate, feeFor, gapBps, splitGross } from "@payline/shared";
import { ChainUnavailable, NetworkFeeTooHigh } from "../src/chain-receipts.js";
import {
  ContractRefused,
  onlyAccountAuth,
  preparedAuth,
  type ChainDestination,
  type ChainPayee,
  type PrepareInput,
  type PreparedTransaction,
  type Registry,
  type RegistryConfig,
  type SubmitResult,
  type WalletChain,
  type WalletSettings,
} from "../src/registry.js";
import { USDC_ISSUER } from "./fake-anchor.js";

const CONTRACT_ID = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";
const USDC_SAC = new Asset("USDC", USDC_ISSUER).contractId(Networks.TESTNET);

export interface FakeReceipt {
  runId: bigint;
  payeeId: number;
  status: "Settled" | "Paid";
  nairaLeg: bigint;
  usdcLeg: bigint;
  feeUsdc: bigint;
  ngnOut: bigint;
  quoteId: string;
  executedRate: bigint;
  referenceRate: bigint;
  /** YYYYMMDD, as the contract keeps it. */
  referenceDate: number;
  gapBps: number;
  ledger: number;
}

interface LegArg {
  payee_id: number;
  gross_usdc: bigint;
  expected_naira_bps: number;
  expected_bank_ref: Uint8Array;
  expected_usdc_wallet: string;
  ngn_out: bigint;
  quote_id: string;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export interface FakeWallet {
  readonly contractId: string;
  /** 65-byte uncompressed P-256 key. */
  readonly publicKey: Uint8Array;
  readonly rules: TreasuryRules;
  settings: WalletSettings;
  /** USDC the wallet sent in the current window, for the spending limit. */
  spent: bigint;
  /** Rules added after deployment: called contract to rule id. */
  extraRules: Map<string, number>;
}

/** Reads a field of an ScVal map by its symbol key. */
function field(map: xdr.ScVal, key: string): xdr.ScVal {
  if (map.type !== "scvMap") throw new Error("expected a map");
  const found = (map.map ?? []).find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === key);
  if (!found) throw new Error(`no ${key} in map`);
  return found.val;
}

function bytesOf(v: xdr.ScVal | undefined): Buffer {
  if (v?.type !== "scvBytes") throw new Error("expected bytes");
  return Buffer.from(v.bytes.value);
}

export class FakeRegistry implements Registry, WalletChain {
  readonly contractId = CONTRACT_ID;
  readonly treasury = Keypair.random();
  /** The admin, when a test wants it apart from the treasury (as on the hosted registry); otherwise the treasury. */
  admin: Keypair | null = null;
  /** Pays for calls that passkey wallets sign; never a signer on them. */
  readonly relayer = Keypair.random();
  readonly wallets = new Map<string, FakeWallet>();
  /** Deploys that the test wants to fail, as when the network is down. */
  failDeploy = false;
  #relayerSequence = 1n;
  readonly anchorAccount = Keypair.random().publicKey();
  readonly feeTo = Keypair.random().publicKey();
  readonly payees = new Map<number, ChainPayee>();
  readonly destinations = new Map<number, ChainDestination>();
  readonly balances = new Map<string, bigint>();
  /** USDC transfers sent through the token contract, in order. */
  readonly transfers: { from: string; to: string; amount: bigint }[] = [];
  readonly xlm = new Map<string, bigint>();
  readonly receipts = new Map<string, FakeReceipt>();
  readonly runs = new Set<string>();
  readonly submitted: string[] = [];
  /** Envelopes that landed, by hash, with what they returned. */
  readonly results = new Map<string, SubmitResult>();
  failing = false;
  /** The next submit lands on-chain but answers "pending", as when polling runs out. */
  slowNext = false;
  now: () => Date = () => new Date();
  #nextId = 1;

  config(): Promise<RegistryConfig> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve({ admin: (this.admin ?? this.treasury).publicKey(), token: USDC_SAC, anchor: this.anchorAccount, settler: this.anchorAccount, feeTo: this.feeTo, feeBps: 50 });
  }

  /** An older payline_registry, deployed before bank_proof and expected_usdc_wallet. */
  old = false;

  bankProof(): Promise<string | null> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    if (this.old) return Promise.reject(new ContractRefused("HostError: Error(WasmVm, MissingValue) trying to invoke non-existent contract function bank_proof", null));
    return Promise.resolve(null);
  }

  /** Contract reads of payees, to show how many the API makes. */
  payeeReads = 0;

  payee(id: number): Promise<ChainPayee | null> {
    this.payeeReads++;
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.payees.get(id) ?? null);
  }

  destination(id: number): Promise<ChainDestination | null> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.payees.get(id)?.accepted ? (this.destinations.get(id) ?? null) : null);
  }

  holdings(address: string): Promise<{ usdc: bigint | null; xlm: bigint | null }> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve({ usdc: this.balances.get(address) ?? null, xlm: this.xlm.get(address) ?? null });
  }

  /** Accounts that can't hold USDC: not funded yet, or no trustline. The token refuses to read them. */
  readonly noTrustline = new Set<string>();

  balance(address: string): Promise<bigint> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    if (this.noTrustline.has(address)) return Promise.reject(new ContractRefused("HostError: Error(Contract, #13) trustline entry is missing for account", null));
    return Promise.resolve(this.balances.get(address) ?? 0n);
  }

  reset(): void {
    this.feeTooHigh = null;
    this.overCap = false;
    this.deployFee = 1_230_000_000n;
    this.payees.clear();
    this.destinations.clear();
    this.balances.clear();
    this.transfers.length = 0;
    this.receipts.clear();
    this.runs.clear();
    this.results.clear();
    this.submitted.length = 0;
    this.prepared.length = 0;
    this.failing = false;
    this.slowNext = false;
    this.failDeploy = false;
    this.wallets.clear();
    this.#nextId = 1;
  }

  /** Adds a payee directly, as if invited and accepted earlier. */
  seedPayee(owner: string, destination: ChainDestination | null, kind: "human" | "agent" = "human", employer: string = this.treasury.publicKey()): number {
    const id = this.#nextId++;
    this.payees.set(id, { id, employer, owner, kind, agent: kind === "agent" ? Keypair.random().publicKey() : null, accepted: destination !== null, active: destination !== null });
    if (destination) this.destinations.set(id, destination);
    return id;
  }

  readonly prepared: PrepareInput[] = [];

  /** Set to make passkey wallet calls fail as if their fee were above the relayer's per-call limit. */
  feeTooHigh: bigint | null = null;
  /** Set to prepare G-signed calls whose rent is above a plain transaction's fee cap (fee_bump). */
  overCap = false;

  async prepare(input: PrepareInput): Promise<PreparedTransaction> {
    if (this.failing) throw new ChainUnavailable("rpc down");
    // Only the relayer's per-call limit refuses up front; a G signer pays its own fee bump instead.
    if (this.feeTooHigh !== null && StrKey.isValidContract(input.source)) throw new NetworkFeeTooHigh(this.feeTooHigh);
    this.prepared.push(input);
    const call = new Contract(input.contractId ?? CONTRACT_ID).call(input.method, ...input.args);
    // Simulation: run the call against current state without keeping the changes.
    this.#apply(input.source, input.method, input.args.map((a) => scValToNative(a) as unknown), true, input.contractId);
    if (!StrKey.isValidContract(input.source)) {
      const tx = new TransactionBuilder(new Account(input.source, String(1 + (input.sequenceOffset ?? 0))), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
        .addOperation(call)
        .setTimebounds(0, Math.floor(input.maxTime.getTime() / 1000))
        .build();
      const ready = this.overCap ? assembleForNetwork(tx, overCapSimulation(), Networks.TESTNET).tx : tx;
      return { xdr: ready.toXDR(), hash: Buffer.from(ready.hash()).toString("hex"), maxTime: input.maxTime };
    }
    // A passkey wallet: one address entry for the wallet, and the relayer as the source. ADDRESS_V2
    // credentials, as testnet's RPC (protocol 30) returns them from simulation.
    const body = call.body;
    if (body.type !== "invokeHostFunction") throw new Error("expected a contract call");
    const func = body.invokeHostFunctionOp.hostFunction;
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("expected a contract call");
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(input.source).toScAddress(),
          nonce: BigInt(`0x${randomBytes(7).toString("hex")}`),
          signatureExpirationLedger: 5_000,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.invokeContract),
        subInvocations: [],
      }),
    });
    onlyAccountAuth([entry], input.source);
    const tx = new TransactionBuilder(new Account(this.relayer.publicKey(), String(this.#relayerSequence)), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.invokeHostFunction({ func, auth: [entry] }))
      .setTimebounds(0, Math.floor(input.maxTime.getTime() / 1000))
      .build();
    return { xdr: tx.toXDR(), hash: Buffer.from(tx.hash()).toString("hex"), maxTime: input.maxTime };
  }

  /** Checks each entry's passkey signature as the wallet's __check_auth would, then runs the call as the wallet. */
  async sponsor(prepared: string, auth: readonly xdr.SorobanAuthorizationEntry[], onBuilt: (built: { hash: string; envelope: string }) => Promise<void>): Promise<SubmitResult> {
    if (this.failing) throw new ChainUnavailable("rpc down");
    const { func, maxTime } = preparedAuth(prepared, Networks.TESTNET);
    const tx = new TransactionBuilder(new Account(this.relayer.publicKey(), String(this.#relayerSequence++)), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.invokeHostFunction({ func, auth: [...auth] }))
      .setTimebounds(0, maxTime)
      .build();
    tx.sign(this.relayer);
    const hash = Buffer.from(tx.hash()).toString("hex");
    const wallet = auth.map((e) => this.#checkPasskey(e));
    if (wallet.some((w) => w === null) || !wallet[0]) return { status: "failed", hash, error: "refused before sending: Error(Auth, InvalidAction)", contractError: null };
    await onBuilt({ hash, envelope: tx.toXDR() });
    this.submitted.push(hash);
    if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("expected a contract call");
    const call = func.invokeContract;
    const contract = Address.fromScAddress(call.contractAddress).toString();
    let result: SubmitResult;
    try {
      const value = this.#apply(wallet[0].contractId, call.functionName.toString(), call.args.map((a) => scValToNative(a) as unknown), false, contract === CONTRACT_ID ? undefined : contract);
      result = { status: "success", hash, ledger: 1000 + this.results.size, returnValue: value };
    } catch (error) {
      if (!(error instanceof ContractRefused)) throw error;
      result = { status: "failed", hash, error: `failed on-chain: ${error.message}`, contractError: error.code };
    }
    this.results.set(hash, result);
    return result;
  }

  /** The wallet whose passkey signed this entry over the right digest, or null. */
  #checkPasskey(e: xdr.SorobanAuthorizationEntry): FakeWallet | null {
    // The host checks V2 entries over the V2 payload; a V1 entry was never prepared here.
    if (e.credentials.type !== "sorobanCredentialsAddressV2") return null;
    const c = e.credentials.addressV2;
    const wallet = this.wallets.get(Address.fromScAddress(c.address).toString());
    if (!wallet || c.signature.type !== "scvMap") return null;
    const ids = ruleIdsFor(e.rootInvocation, wallet.rules);
    const digest = authDigest(wallet.contractId, entrySignaturePayload(e, Networks.TESTNET, c.signatureExpirationLedger), ids);
    const idList = field(c.signature, "context_rule_ids");
    const claimed = idList.type === "scvVec" ? (idList.vec ?? []).map((v) => (v.type === "scvU32" ? v.u32 : -1)) : [];
    if (claimed.join() !== ids.join()) return null;
    const signers = field(c.signature, "signers");
    const signer = signers.type === "scvMap" ? signers.map?.[0] : undefined;
    if (!signer) return null;
    const sigData = xdr.ScVal.fromXDR(bytesOf(signer.val));
    const authData = bytesOf(field(sigData, "authenticator_data"));
    const clientData = bytesOf(field(sigData, "client_data"));
    const signature = bytesOf(field(sigData, "signature"));
    const client = JSON.parse(clientData.toString()) as { type: string; challenge: string };
    if (client.type !== "webauthn.get" || client.challenge !== Buffer.from(digest).toString("base64url")) return null;
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: Buffer.from(wallet.publicKey.subarray(1, 33)).toString("base64url"), y: Buffer.from(wallet.publicKey.subarray(33)).toString("base64url") },
      format: "jwk",
    });
    const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
    return verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, signature) ? wallet : null;
  }

  // ------------------------------------------------------------ WalletChain

  /** Set to make wallet deploys cost this many stroops (refused above the caller's limit). */
  deployFee = 1_230_000_000n;

  async deployWallet(_accountWasmHash: string, args: xdr.ScVal[], maxFeeStroops: bigint): Promise<{ contractId: string; hash: string }> {
    if (this.deployFee > maxFeeStroops) throw new NetworkFeeTooHigh(this.deployFee);
    if (this.failing || this.failDeploy) throw new ChainUnavailable("rpc down");
    const [owner, , , , , limit] = args;
    const keyData = owner?.type === "scvVec" ? bytesOf(owner.vec?.[2]) : undefined;
    if (!keyData || !limit) throw new Error("unexpected constructor arguments");
    const contractId = StrKey.encodeContract(randomBytes(32));
    const native = scValToNative(limit) as { spending_limit: bigint; period_ledgers: number };
    this.wallets.set(contractId, {
      contractId,
      publicKey: new Uint8Array(keyData.subarray(0, 65)),
      rules: { account: contractId, registry: CONTRACT_ID, usdc: USDC_SAC, adminRule: 0, payrollRule: 1, usdcRule: 2 },
      settings: { spendingLimit: native.spending_limit, periodLedgers: native.period_ledgers },
      spent: 0n,
      extraRules: new Map(),
    });
    return { contractId, hash: randomBytes(32).toString("hex") };
  }

  async walletRules(contractId: string): Promise<TreasuryRules> {
    const w = this.wallets.get(contractId);
    if (!w) throw new ChainUnavailable("no such contract");
    return w.rules;
  }

  async walletOwner(contractId: string): Promise<xdr.ScVal> {
    const w = this.wallets.get(contractId);
    if (!w) throw new ChainUnavailable("no such contract");
    return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("External"), xdr.ScVal.scvBytes(Buffer.from(w.publicKey))]);
  }

  async walletRuleFor(contractId: string, target: string): Promise<number | null> {
    const w = this.wallets.get(contractId);
    if (!w) throw new ChainUnavailable("no such contract");
    if (w.rules.registry === target) return w.rules.payrollRule;
    return w.extraRules.get(target) ?? null;
  }

  /** Makes a wallet look like one deployed for an earlier registry. */
  oldRegistry(contractId: string, registry: string): void {
    const w = this.wallets.get(contractId);
    if (!w) throw new Error("no such wallet");
    (w as { rules: TreasuryRules }).rules = { ...w.rules, registry };
  }

  async walletSettings(contractId: string): Promise<WalletSettings> {
    const w = this.wallets.get(contractId);
    if (!w) throw new ChainUnavailable("no such contract");
    return w.settings;
  }

  async submit(envelope: string): Promise<SubmitResult> {
    if (this.failing) throw new ChainUnavailable("rpc down");
    const parsed = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
    const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
    const hash = Buffer.from(parsed.hash()).toString("hex");
    this.submitted.push(hash);
    const done = this.results.get(hash);
    if (done) return done;
    const signer = Keypair.fromPublicKey(tx.source);
    // In this SDK a signature is { signature: { value: Uint8Array } }.
    const bytes = (s: unknown): Buffer => Buffer.from((s as { signature: { value: Uint8Array } }).signature.value);
    if (parsed instanceof FeeBumpTransaction) {
      const payer = Keypair.fromPublicKey(parsed.feeSource);
      if (!parsed.signatures.some((s) => payer.verify(Buffer.from(parsed.hash()), bytes(s)))) {
        return { status: "failed", hash, error: "rejected before it ran: txFeeBumpInnerFailed", contractError: null };
      }
    } else if (needsFeeBump(tx)) {
      return { status: "failed", hash, error: "rejected before it ran: txInsufficientFee", contractError: null };
    }
    if (!tx.signatures.some((s) => signer.verify(Buffer.from(tx.hash()), bytes(s)))) {
      return { status: "failed", hash, error: "rejected before it ran: txBadAuth", contractError: null };
    }
    if (Number(tx.timeBounds?.maxTime ?? 0) * 1000 < this.now().getTime()) {
      return { status: "failed", hash, error: "rejected before it ran: txTooLate", contractError: null };
    }
    const invoke = (tx.operations[0] as unknown as { func: { invokeContract: { functionName: { bytes: Uint8Array }; args: xdr.ScVal[] } } }).func.invokeContract;
    let result: SubmitResult;
    try {
      const value = this.#apply(tx.source, Buffer.from(invoke.functionName.bytes).toString(), invoke.args.map((a) => scValToNative(a) as unknown), false);
      result = { status: "success", hash, ledger: 1000 + this.results.size, returnValue: value };
    } catch (error) {
      if (!(error instanceof ContractRefused)) throw error;
      result = { status: "failed", hash, error: `failed on-chain: ${error.message}`, contractError: error.code };
    }
    this.results.set(hash, result);
    if (this.slowNext) {
      this.slowNext = false;
      return { status: "pending", hash };
    }
    return result;
  }

  status(hash: string): Promise<SubmitResult> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.results.get(hash) ?? { status: "pending", hash });
  }

  #refuse(code: number): never {
    throw new ContractRefused(`HostError: Error(Contract, #${code})`, code);
  }

  #apply(source: string, method: string, args: unknown[], dryRun: boolean, contractId?: string): unknown {
    if (contractId === USDC_SAC) {
      // SEP-41 transfer on the USDC contract: only the sender may move its own tokens.
      const [from, to, amount] = args as [string, string, bigint];
      if (method !== "transfer" || from !== source) throw new Error(`fake token has no ${method} from ${source}`);
      if (amount <= 0n || (this.balances.get(from) ?? 0n) < amount) throw new ContractRefused("HostError: Error(Contract, #10)", 10);
      if (!dryRun) {
        this.balances.set(from, (this.balances.get(from) ?? 0n) - amount);
        this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
        this.transfers.push({ from, to, amount });
      }
      return null;
    }
    if (contractId !== undefined) {
      const wallet = this.wallets.get(contractId);
      if (wallet && method === "add_context_rule" && source === contractId) {
        const [type] = args as [[string, string]];
        if (type[0] !== "CallContract") throw new Error("fake wallet only adds CallContract rules");
        if (!dryRun) {
          const id = 3 + wallet.extraRules.size;
          wallet.extraRules.set(type[1], id);
          // The signature check here picks the payroll rule from `rules`, as the client does.
          (wallet as { rules: TreasuryRules }).rules = { ...wallet.rules, registry: type[1], payrollRule: id };
        }
        return null;
      }
      if (!wallet || method !== "set_treasury_limit" || source !== contractId) throw new Error(`fake wallet has no ${method} for ${source}`);
      const [limit] = args as [bigint];
      if (limit <= 0n) this.#refuse(4101);
      if (!dryRun) wallet.settings = { ...wallet.settings, spendingLimit: limit };
      return null;
    }
    switch (method) {
      case "invite_payee": {
        const [employer, owner, kind, agent] = args as [string, string, number, string | null];
        if (source !== employer) throw new Error("invite_payee must be signed by the employer it names");
        if (!((kind === 1 && agent !== null && agent !== owner) || (kind === 0 && agent === null))) this.#refuse(RegistryError.InvalidPayee);
        if (dryRun) return this.#nextId;
        const id = this.#nextId++;
        this.payees.set(id, { id, employer, owner, kind: kind === 1 ? "agent" : "human", agent, accepted: false, active: false });
        return id;
      }
      case "remove_payee":
      case "reinvite_payee": {
        const [id] = args as [number];
        const payee = this.payees.get(id);
        if (!payee) return this.#refuse(RegistryError.PayeeNotFound);
        if (source !== payee.employer) throw new Error(`${method} must be signed by the payee's employer`);
        if (method === "reinvite_payee" && (!payee.accepted || payee.active)) this.#refuse(RegistryError.PayeeNotRemoved);
        if (dryRun) return null;
        this.payees.set(id, method === "remove_payee" ? { ...payee, accepted: true, active: false } : { ...payee, accepted: false });
        return null;
      }
      case "accept_invite":
      case "set_destination": {
        const [id, d] = args as [number, { bank_ref: Uint8Array; naira_bps: number; usdc_wallet: string }];
        const payee = this.payees.get(id);
        if (!payee) return this.#refuse(RegistryError.PayeeNotFound);
        if (source !== payee.owner) throw new Error(`${method} must come from the payee's owner`);
        if (method === "accept_invite" && payee.accepted) this.#refuse(RegistryError.AlreadyAccepted);
        if (method === "set_destination" && !payee.accepted) this.#refuse(RegistryError.PayeeNotAccepted);
        if (method === "set_destination" && !payee.active) this.#refuse(RegistryError.PayeeInactive);
        if (d.naira_bps > 10_000) this.#refuse(RegistryError.InvalidBps);
        if (dryRun) return null;
        this.destinations.set(id, { nairaBps: d.naira_bps, usdcWallet: d.usdc_wallet, bankRef: hex(d.bank_ref) });
        this.payees.set(id, { ...payee, accepted: true, active: true });
        return null;
      }
      case "run_payroll": {
        const [employer, runId, chunk, legs, rate, referenceDate] = args as [string, bigint, number, LegArg[], bigint, number];
        if (source !== employer) throw new Error("run_payroll must be signed by the employer it names");
        if (legs.length === 0) this.#refuse(RegistryError.EmptyRun);
        if (legs.length > 50) this.#refuse(RegistryError.TooManyLegs);
        if (rate <= 0n) this.#refuse(RegistryError.InvalidRate);
        if (this.runs.has(`${employer}:${runId}:${chunk}`)) this.#refuse(RegistryError.RunExists);
        let gross = 0n;
        let fees = 0n;
        let naira = 0n;
        const writes: FakeReceipt[] = [];
        const wallets: [string, bigint][] = [];
        for (const leg of legs) {
          const payee = this.payees.get(leg.payee_id);
          if (!payee) this.#refuse(RegistryError.PayeeNotFound);
          if (payee.employer !== employer) this.#refuse(RegistryError.NotEmployer);
          if (!payee.active) this.#refuse(RegistryError.PayeeInactive);
          const d = this.destinations.get(leg.payee_id);
          if (!d) return this.#refuse(RegistryError.PayeeNotAccepted);
          if (d.nairaBps !== leg.expected_naira_bps || d.bankRef !== hex(leg.expected_bank_ref) || d.usdcWallet !== String(leg.expected_usdc_wallet)) this.#refuse(RegistryError.DestinationChanged);
          if (this.receipts.has(`${runId}:${leg.payee_id}`) || writes.some((w) => w.payeeId === leg.payee_id)) this.#refuse(RegistryError.DuplicatePayee);
          const { nairaLegUsdc, usdcLeg } = splitGross(leg.gross_usdc, d.nairaBps);
          if (nairaLegUsdc > 0n && (leg.ngn_out <= 0n || leg.quote_id === "")) this.#refuse(RegistryError.MissingQuote);
          if (nairaLegUsdc === 0n && leg.ngn_out !== 0n) this.#refuse(RegistryError.InvalidAmount);
          const fee = feeFor(leg.gross_usdc, 50);
          gross += leg.gross_usdc;
          fees += fee;
          naira += nairaLegUsdc;
          if (usdcLeg > 0n) wallets.push([d.usdcWallet, usdcLeg]);
          const executed = nairaLegUsdc > 0n ? executedRate(nairaLegUsdc, leg.ngn_out) : 0n;
          writes.push({
            runId,
            payeeId: leg.payee_id,
            status: nairaLegUsdc > 0n ? "Settled" : "Paid",
            nairaLeg: nairaLegUsdc,
            usdcLeg,
            feeUsdc: fee,
            ngnOut: leg.ngn_out,
            quoteId: leg.quote_id,
            executedRate: executed,
            referenceRate: rate,
            referenceDate,
            gapBps: nairaLegUsdc > 0n ? gapBps(rate, executed) : 0,
            ledger: 1_000 + this.runs.size,
          });
        }
        if ((this.balances.get(employer) ?? 0n) < gross + fees) throw new ContractRefused("HostError: Error(Contract, #19)", 19);
        if (dryRun) return gross + fees;
        this.runs.add(`${employer}:${runId}:${chunk}`);
        this.balances.set(employer, (this.balances.get(employer) ?? 0n) - gross - fees);
        for (const [w, amount] of wallets) this.balances.set(w, (this.balances.get(w) ?? 0n) + amount);
        this.balances.set(this.anchorAccount, (this.balances.get(this.anchorAccount) ?? 0n) + naira);
        this.balances.set(this.feeTo, (this.balances.get(this.feeTo) ?? 0n) + fees);
        for (const w of writes) this.receipts.set(`${runId}:${w.payeeId}`, w);
        return gross + fees;
      }
      default:
        throw new Error(`fake registry has no ${method}`);
    }
  }
}

/** Signs a prepared transaction's XDR with `who`, as a wallet would. */
export function sign(xdrText: string, who: Keypair): string {
  const tx = TransactionBuilder.fromXDR(xdrText, Networks.TESTNET);
  tx.sign(who);
  return tx.toXDR();
}

/** A simulation whose rent (700 XLM) is above what a plain transaction may carry. */
function overCapSimulation(): rpc.Api.SimulateTransactionSuccessResponse {
  return {
    id: "1",
    latestLedger: 1,
    events: [],
    _parsed: true,
    minResourceFee: "7000000000",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
    transactionData: new SorobanDataBuilder().setResources(1_000_000, 1_000, 3_200).setResourceFee("7000000000"),
  } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
}
