// An in-memory payline_registry with the same rules the contract enforces for
// the calls the API prepares: real transactions are built, signed by the test
// with the right keypair, and refused unless the source account signed them.
import { Account, Asset, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder, scValToNative, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { RegistryError } from "@payline/stellar";
import { executedRate, feeFor, gapBps, splitGross } from "@payline/shared";
import { ChainUnavailable } from "../src/chain-receipts.js";
import { ContractRefused, type ChainDestination, type ChainPayee, type PrepareInput, type PreparedTransaction, type Registry, type RegistryConfig, type SubmitResult } from "../src/registry.js";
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
  ngn_out: bigint;
  quote_id: string;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export class FakeRegistry implements Registry {
  readonly treasury = Keypair.random();
  readonly anchorAccount = Keypair.random().publicKey();
  readonly feeTo = Keypair.random().publicKey();
  readonly payees = new Map<number, ChainPayee>();
  readonly destinations = new Map<number, ChainDestination>();
  readonly balances = new Map<string, bigint>();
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
    const t = this.treasury.publicKey();
    return Promise.resolve({ admin: t, treasury: t, token: USDC_SAC, anchor: this.anchorAccount, settler: this.anchorAccount, feeTo: this.feeTo, feeBps: 50 });
  }

  payee(id: number): Promise<ChainPayee | null> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.payees.get(id) ?? null);
  }

  destination(id: number): Promise<ChainDestination | null> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.payees.get(id)?.accepted ? (this.destinations.get(id) ?? null) : null);
  }

  balance(address: string): Promise<bigint> {
    if (this.failing) return Promise.reject(new ChainUnavailable("rpc down"));
    return Promise.resolve(this.balances.get(address) ?? 0n);
  }

  reset(): void {
    this.payees.clear();
    this.destinations.clear();
    this.balances.clear();
    this.receipts.clear();
    this.runs.clear();
    this.results.clear();
    this.submitted.length = 0;
    this.prepared.length = 0;
    this.failing = false;
    this.slowNext = false;
    this.#nextId = 1;
  }

  /** Adds a payee directly, as if invited and accepted earlier. */
  seedPayee(owner: string, destination: ChainDestination | null, kind: "human" | "agent" = "human"): number {
    const id = this.#nextId++;
    this.payees.set(id, { id, owner, kind, agent: kind === "agent" ? Keypair.random().publicKey() : null, accepted: destination !== null, active: destination !== null });
    if (destination) this.destinations.set(id, destination);
    return id;
  }

  readonly prepared: PrepareInput[] = [];

  async prepare(input: PrepareInput): Promise<PreparedTransaction> {
    if (this.failing) throw new ChainUnavailable("rpc down");
    this.prepared.push(input);
    const tx = new TransactionBuilder(new Account(input.source, String(1 + (input.sequenceOffset ?? 0))), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(CONTRACT_ID).call(input.method, ...input.args))
      .setTimebounds(0, Math.floor(input.maxTime.getTime() / 1000))
      .build();
    // Simulation: run the call against current state without keeping the changes.
    this.#apply(input.source, input.method, input.args.map((a) => scValToNative(a) as unknown), true);
    return { xdr: tx.toXDR(), hash: Buffer.from(tx.hash()).toString("hex"), maxTime: input.maxTime };
  }

  async submit(envelope: string): Promise<SubmitResult> {
    if (this.failing) throw new ChainUnavailable("rpc down");
    const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as Transaction;
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.submitted.push(hash);
    const done = this.results.get(hash);
    if (done) return done;
    const signer = Keypair.fromPublicKey(tx.source);
    // In this SDK a signature is { signature: { value: Uint8Array } }.
    const bytes = (s: unknown): Buffer => Buffer.from((s as { signature: { value: Uint8Array } }).signature.value);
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

  #apply(source: string, method: string, args: unknown[], dryRun: boolean): unknown {
    const t = this.treasury.publicKey();
    switch (method) {
      case "invite_payee": {
        if (source !== t) throw new Error("invite_payee must come from the admin");
        const [owner, kind, agent] = args as [string, number, string | null];
        if (!((kind === 1 && agent !== null && agent !== owner) || (kind === 0 && agent === null))) this.#refuse(RegistryError.InvalidPayee);
        if (dryRun) return this.#nextId;
        const id = this.#nextId++;
        this.payees.set(id, { id, owner, kind: kind === 1 ? "agent" : "human", agent, accepted: false, active: false });
        return id;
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
        if (source !== t) throw new Error("run_payroll must come from the treasury");
        const [runId, chunk, legs, rate, referenceDate] = args as [bigint, number, LegArg[], bigint, number];
        if (legs.length === 0) this.#refuse(RegistryError.EmptyRun);
        if (legs.length > 50) this.#refuse(RegistryError.TooManyLegs);
        if (rate <= 0n) this.#refuse(RegistryError.InvalidRate);
        if (this.runs.has(`${runId}:${chunk}`)) this.#refuse(RegistryError.RunExists);
        let gross = 0n;
        let fees = 0n;
        let naira = 0n;
        const writes: FakeReceipt[] = [];
        const wallets: [string, bigint][] = [];
        for (const leg of legs) {
          const payee = this.payees.get(leg.payee_id);
          if (!payee) this.#refuse(RegistryError.PayeeNotFound);
          if (!payee.active) this.#refuse(RegistryError.PayeeInactive);
          const d = this.destinations.get(leg.payee_id);
          if (!d) return this.#refuse(RegistryError.PayeeNotAccepted);
          if (d.nairaBps !== leg.expected_naira_bps || d.bankRef !== hex(leg.expected_bank_ref)) this.#refuse(RegistryError.DestinationChanged);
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
        if ((this.balances.get(t) ?? 0n) < gross + fees) throw new ContractRefused("HostError: Error(Contract, #19)", 19);
        if (dryRun) return gross + fees;
        this.runs.add(`${runId}:${chunk}`);
        this.balances.set(t, (this.balances.get(t) ?? 0n) - gross - fees);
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
