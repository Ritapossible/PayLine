// Payroll for the one employer the payline_registry contract serves: payees,
// their destinations, and runs that pay many people in one signed call.
//
// The API holds no key that can sign for the treasury, the admin or a payee
// owner. It reads the contract, builds unsigned transactions for the right
// person to sign in their own wallet, and submits a signed envelope only when
// its hash is exactly the one it built. So nothing here can move money or
// change where anyone's pay goes on its own. Amounts, splits, fees and quotes
// are plain integer code.
import { randomBytes } from "node:crypto";
import { FeeBumpTransaction, Networks, StrKey, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { feeFor, newId, splitGross } from "@payline/shared";
import { RegistryError, addressAuth, needsFeeBump, destination as destinationScVal, optionAddress, payeeKind, payrollLeg, scv } from "@payline/stellar";
import type { Session } from "./accounts.js";
import { AnchorError, type AnchorClient, type AnchorLegStatus, type AnchorPayrollLeg, type AnchorPayrollQuote } from "./anchor.js";
import { ChainUnavailable, NetworkFeeTooHigh, type ChainReceipt, type ReceiptReader } from "./chain-receipts.js";
import { big, withTransaction, type Db, type Queryable } from "./db.js";
import { ApiError } from "./errors.js";
import { recordEvent } from "./events.js";
import { fromAnchor, type Payout } from "./payouts.js";
import type { RelayerBudget } from "./relayer-budget.js";
import { runBody } from "./routes-payroll.js";
import {
  ContractRefused,
  preparedAuth,
  type ChainDestination,
  type ChainPayee,
  type PrepareInput,
  type PreparedTransaction,
  type Registry,
  type RegistryConfig,
  type Holdings,
  type SubmitResult,
} from "./registry.js";
import { TtlCache } from "./ttl-cache.js";

/** How long a wallet balance read is reused. */
const HOLDINGS_TTL_MS = 20_000;

/** The contract pays at most this many payees per run_payroll call. */
export const CHUNK_SIZE = 50;
export const MAX_RUN_LEGS = 500;
const MAX_PAYEES_LISTED = 500;
/** A run's transactions must land this long before the first quote expires. */
const QUOTE_MARGIN_MS = 15_000;
/** Refuse a preview that would leave the signer less than this to sign and send. */
const MIN_SIGNING_WINDOW_MS = 60_000;
/** Invites and destination changes have no quote, so they get this long. */
const ADMIN_TX_TTL_MS = 15 * 60_000;
/** A submitted transaction that the network still has not seen this long after its max time never will. */
const EXPIRY_GRACE_MS = 60_000;
const ZERO_BANK_REF = "0".repeat(64);
const HEX32 = /^[0-9a-f]{64}$/;

export const TX_KINDS = ["invite_payee", "accept_invite", "set_destination", "run_payroll", "set_wallet_limit", "fund_payout", "connect_wallet_registry", "remove_payee", "reinvite_payee"] as const;
/** OpenZeppelin's spending limit policy: a passkey wallet tried to send more USDC than its limit allows in the window. */
export const SPENDING_LIMIT_EXCEEDED = 3221;
export const TX_STATUSES = ["prepared", "submitting", "pending", "succeeded", "failed", "expired"] as const;
export const LEG_STATUSES = ["awaiting_signature", "in_progress", "failed", "expired", "settling", "paying_bank", "paid", "refunding", "refunded", "needs_support"] as const;
export const RUN_STATUSES = ["awaiting_signature", "in_progress", "settling", "completed", "partial", "needs_support", "failed", "expired"] as const;
export type TxKind = (typeof TX_KINDS)[number];
export type TxStatus = (typeof TX_STATUSES)[number];

export interface PreparedTx {
  readonly id: string;
  readonly kind: TxKind;
  readonly source: string;
  readonly hash: string;
  readonly xdr: string;
  readonly maxTime: Date;
  readonly status: TxStatus;
  readonly ledger: number | null;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly payeeId: number | null;
  readonly payrollRunId: string | null;
  readonly chunk: number | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface BankAccount {
  readonly bankRef: string;
  readonly bankCode: string;
  readonly bankName: string;
  readonly accountMasked: string;
  readonly accountName: string;
}

export interface PayeeView {
  readonly payee: ChainPayee;
  readonly destination: ChainDestination | null;
  /** The readable bank account behind the destination's bank_ref, when it was registered through Payline. */
  readonly bank: BankAccount | null;
}

export type LegStatus = (typeof LEG_STATUSES)[number];
/** Leg statuses nothing more happens to. A leg in needs_support is not one: the anchor's operator can retry or refund it. */
const FINAL_LEG = new Set<LegStatus>(["failed", "expired", "paid", "refunded"]);
/** How often the worker looks again at a run whose legs are still moving. */
const CLOSE_CHECK_MS = 15_000;
/** How long payee and destination reads for listing are reused (writes through the API clear them at once). */
const CHAIN_READ_TTL_MS = 30_000;
/** How long the anchor's leg statuses are reused when listing runs (one run's own page always reads them fresh). */
const LIST_ANCHOR_TTL_MS = 10_000;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunLeg {
  readonly payeeId: number;
  readonly position: number;
  readonly chunk: number;
  readonly owner: string;
  readonly kind: "human" | "agent";
  readonly nairaBps: number;
  readonly bankRef: string;
  readonly usdcWallet: string;
  readonly grossUsdc: bigint;
  readonly nairaLegUsdc: bigint;
  readonly usdcLeg: bigint;
  readonly feeUsdc: bigint;
  readonly ngnOut: bigint;
  readonly quoteId: string | null;
  readonly quoteExpiresAt: Date | null;
  readonly executedRate: bigint | null;
  readonly gapBps: number | null;
  readonly bank: BankAccount | null;
  readonly status: LegStatus;
  readonly bankTransferId: string | null;
  readonly bankReference: string | null;
  readonly refundTx: string | null;
  readonly failure: string | null;
  /**
   * Nothing more will happen to this leg. Usually the same as a final status,
   * but a leg the anchor abandoned shows as needs_support (a person should look
   * at it) and is still final: the anchor never moves it again, so the run closes.
   */
  readonly final: boolean;
}

export interface PayrollRun {
  readonly id: string;
  readonly runId: bigint;
  readonly status: RunStatus;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly grossUsdc: bigint;
  readonly feeUsdc: bigint;
  readonly totalUsdc: bigint;
  readonly nairaUsdc: bigint;
  readonly usdcUsdc: bigint;
  readonly ngnOut: bigint;
  readonly feeBps: number;
  readonly legs: readonly RunLeg[];
  readonly transactions: readonly PreparedTx[];
  readonly createdAt: Date;
}

export interface ReferenceRateSource {
  (): Promise<{ readonly rate: bigint; readonly rateDate: string }>;
}

export interface PayrollServiceOptions {
  readonly db: Db;
  readonly registry: Registry;
  readonly anchor: AnchorClient;
  /** The CBN rate, used only when a run has no naira legs (otherwise the anchor's quotes carry it). */
  readonly referenceRate: ReferenceRateSource;
  /** Reads payslips' receipts back from the contract; without it a payslip's proof is `unavailable`. */
  readonly receipts?: ReceiptReader;
  readonly networkPassphrase?: string;
  /**
   * Most the passkey relayer pays in network fees for one person's calls per
   * rolling 24 hours, in stroops. Each sponsored send counts its maximum fee
   * before it goes out; over the budget it is refused (relayer_budget_exceeded).
   */
  /** Counts every fee the passkey relayer pays; without it, sponsored calls are not limited. */
  readonly relayerBudget?: RelayerBudget;
  readonly now?: () => Date;
  readonly log?: (message: string) => void;
}

/** One payee's pay from one run that landed on Stellar, as the payee (or the employer) sees it. */
export interface Payslip {
  readonly runId: string;
  readonly chainRunId: bigint;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly leg: RunLeg;
  /** The run_payroll transaction that paid this leg and wrote its receipt. */
  readonly tx: PreparedTx;
  readonly createdAt: Date;
}

export type PayslipProofState = "verified" | "mismatch" | "not_written" | "unavailable";

export interface PayslipProof {
  readonly state: PayslipProofState;
  readonly receipt: ChainReceipt | null;
  readonly mismatches: readonly string[];
  readonly message: string | null;
}

export interface Treasury {
  readonly account: string;
  readonly usdcBalance: bigint;
  /** False when the account is not on the network yet or has no USDC trustline: it holds no USDC and cannot receive any. */
  readonly usdcReady: boolean;
  readonly feeBps: number;
}

export const PAYSLIPS_PAGE_MAX = 100;

/** Which of a payslip's fields the contract's receipt must equal. The bank account is an HMAC on-chain, so it is not compared. */
export function comparePayslip(p: Payslip, c: ChainReceipt): string[] {
  const l = p.leg;
  const checks: [string, boolean][] = [
    ["gross_usdc", c.grossUsdc === l.grossUsdc],
    ["usdc_leg_usdc", c.usdcLeg === l.usdcLeg],
    ["naira_leg_usdc", c.nairaLegUsdc === l.nairaLegUsdc],
    ["amount_ngn", c.ngnOut === l.ngnOut],
    ["fee_usdc", c.feeUsdc === l.feeUsdc],
    ["reference_rate", c.referenceRate === p.referenceRate],
    ["reference_date", c.referenceDate === Number(p.referenceDate.replaceAll("-", ""))],
    ["quote_id", c.quoteId === (l.quoteId ?? "")],
  ];
  // A USDC-only leg has no executed rate; the contract stores 0 for both.
  if (l.quoteId) checks.push(["executed_rate", c.executedRate === l.executedRate], ["gap_bps", c.gapBps === l.gapBps]);
  return checks.filter(([, ok]) => !ok).map(([field]) => field);
}

// ---------------------------------------------------------------- helpers

const isAddress = (a: string) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a);

async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i] as T, i);
    }
  });
  await Promise.all(lanes);
  return out;
}

/** A random u63 run id: two Payline databases on one contract never pick the same one. */
export function newRunId(): bigint {
  const id = randomBytes(8).readBigUInt64BE() & 0x7fff_ffff_ffff_ffffn;
  return id === 0n ? 1n : id;
}

/** What the API tells a caller when the network is unreachable. */
function chainError(error: unknown): unknown {
  if (error instanceof ChainUnavailable) return new ApiError("chain_unavailable", "Stellar testnet RPC is unavailable; try again");
  if (error instanceof NetworkFeeTooHigh)
    return new ApiError("network_fee_too_high", `Stellar testnet's storage fees for this call (${error.feeStroops / 10_000_000n} XLM) are above what Payline pays for a passkey wallet's call. Nothing was sent; try again later.`);
  return error;
}

/** A refusal from the contract, as an error the caller can act on. */
export function refusedError(error: unknown): unknown {
  if (!(error instanceof ContractRefused)) return chainError(error);
  switch (error.code) {
    case RegistryError.PayeeNotFound:
      return new ApiError("not_found", "no such payee");
    case RegistryError.NotEmployer:
      return new ApiError("not_found", "no such payee: a run pays only this business's own payees");
    case RegistryError.PayeeInactive:
    case RegistryError.PayeeNotAccepted:
      return new ApiError("payee_not_ready", "the payee has not accepted their invite or was removed");
    case RegistryError.AlreadyAccepted:
      return new ApiError("invalid_request", "this invite was already accepted; change the destination instead");
    case RegistryError.DestinationChanged:
      return new ApiError("destination_changed", "a payee changed their destination since the preview; preview the run again");
    case RegistryError.InvalidBps:
      return new ApiError("invalid_request", "naira_bps must be between 0 and 10000");
    case RegistryError.InvalidPayee:
      return new ApiError("invalid_request", "an agent payee needs an agent address other than the owner; a person needs none");
    case RegistryError.InvalidAmount:
    case RegistryError.Overflow:
      return new ApiError("invalid_amount", "the contract refused an amount in this run");
    case SPENDING_LIMIT_EXCEEDED:
      return new ApiError("over_wallet_limit", "this would send more USDC than the wallet's spending limit allows today");
    case RegistryError.OracleUnavailable:
    case RegistryError.OracleStale:
      return new ApiError("rate_check_failed", "the price oracles have no fresh rate, so the contract cannot check this run's naira rates; try again shortly");
    case RegistryError.ReferenceOffOracle:
    case RegistryError.RateOffOracle:
      return new ApiError("rate_check_failed", "the contract refused a naira rate that is too far from the market rate; quote the run again");
    default:
      return new ApiError("upstream_error", `the contract refused this call: ${error.message.split("\n")[0] ?? error.message}`);
  }
}

/** The error code kept on a transaction that failed on-chain. */
export function failureCode(contractError: number | null): string {
  switch (contractError) {
    case null:
      return "rejected";
    case RegistryError.DestinationChanged:
      return "destination_changed";
    case RegistryError.PayeeInactive:
    case RegistryError.PayeeNotAccepted:
      return "payee_not_ready";
    case RegistryError.RunExists:
    case RegistryError.DuplicatePayee:
      return "already_paid";
    case RegistryError.InsufficientBalance:
      return "treasury_short";
    case SPENDING_LIMIT_EXCEEDED:
      return "over_wallet_limit";
    case RegistryError.OracleUnavailable:
    case RegistryError.OracleStale:
    case RegistryError.ReferenceOffOracle:
    case RegistryError.RateOffOracle:
      return "rate_check_failed";
    default:
      return `contract_error_${contractError}`;
  }
}

const toTx = (r: Record<string, unknown>): PreparedTx => ({
  id: String(r["id"]),
  kind: r["kind"] as TxKind,
  source: String(r["source"]),
  hash: String(r["tx_hash"]),
  xdr: String(r["envelope_xdr"]),
  maxTime: r["max_time"] as Date,
  status: r["status"] as TxStatus,
  ledger: r["ledger"] === null ? null : Number(r["ledger"]),
  error: (r["error"] as string | null) ?? null,
  errorCode: (r["error_code"] as string | null) ?? null,
  payeeId: r["payee_id"] === null ? null : Number(r["payee_id"]),
  payrollRunId: (r["payroll_run_id"] as string | null) ?? null,
  chunk: r["chunk"] === null ? null : Number(r["chunk"]),
  createdAt: r["created_at"] as Date,
  updatedAt: r["updated_at"] as Date,
});

const toBank = (r: Record<string, unknown>): BankAccount => ({
  bankRef: String(r["bank_ref"]),
  bankCode: String(r["bank_code"]),
  bankName: String(r["bank_name"]),
  accountMasked: String(r["account_masked"]),
  accountName: String(r["account_name"]),
});

/** The anchor's leg statuses it never moves a leg out of; `abandoned` shows as needs_support but is one of them. */
const ANCHOR_FINAL = new Set<AnchorLegStatus>(["paid", "refunded", "abandoned"]);

const ANCHOR_LEG: Record<AnchorLegStatus, LegStatus> = {
  awaiting_receipt: "settling",
  settled: "settling",
  paying_bank: "paying_bank",
  paid: "paid",
  refunding: "refunding",
  refunded: "refunded",
  abandoned: "needs_support",
  needs_support: "needs_support",
};

/** A run's status from its transactions and legs. */
export function runStatus(txs: readonly TxStatus[], legs: readonly LegStatus[]): RunStatus {
  const succeeded = txs.filter((s) => s === "succeeded").length;
  const open = txs.some((s) => s === "prepared" || s === "submitting" || s === "pending");
  if (succeeded === txs.length) {
    if (legs.includes("needs_support")) return "needs_support";
    return legs.every((s) => s === "paid" || s === "refunded") ? "completed" : "settling";
  }
  if (succeeded === 0) {
    if (txs.some((s) => s === "submitting" || s === "pending")) return "in_progress";
    if (open) return "awaiting_signature";
    return txs.every((s) => s === "expired") ? "expired" : "failed";
  }
  if (txs.some((s) => s === "submitting" || s === "pending")) return "in_progress";
  if (open) return "awaiting_signature";
  return legs.includes("needs_support") ? "needs_support" : "partial";
}

export interface RunLine {
  readonly payeeId: number;
  readonly grossUsdc: bigint;
}

// ---------------------------------------------------------------- service

export class PayrollService {
  readonly #db: Db;
  readonly #registry: Registry;
  readonly #anchor: AnchorClient;
  readonly #referenceRate: ReferenceRateSource;
  readonly #receipts: ReceiptReader | undefined;
  readonly #passphrase: string;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #relayerBudget: RelayerBudget | undefined;
  /** Balances read in the last 20 seconds, per address, so a dashboard left open doesn't hit Soroban RPC on every refresh. */
  readonly #held: TtlCache<Promise<Holdings>>;
  /** Payee and destination reads for listing, shared by every caller for a short while. */
  readonly #chainReads = new Map<string, { at: number; value: Promise<unknown> }>();
  readonly #anchorRuns = new Map<string, { at: number; legs: AnchorPayrollLeg[] }>();

  constructor(o: PayrollServiceOptions) {
    this.#db = o.db;
    this.#registry = o.registry;
    this.#anchor = o.anchor;
    this.#referenceRate = o.referenceRate;
    this.#receipts = o.receipts;
    this.#passphrase = o.networkPassphrase ?? Networks.TESTNET;
    this.#now = o.now ?? (() => new Date());
    this.#log = o.log ?? (() => undefined);
    this.#relayerBudget = o.relayerBudget;
    this.#held = new TtlCache<Promise<Holdings>>({ ttlMs: HOLDINGS_TTL_MS, maxEntries: 2_000, now: () => this.#now().getTime() });
  }

  /**
   * USDC and XLM an address holds on testnet, at most 20 seconds old. Callers
   * reading the same address at once share one RPC read; a failed read is
   * not kept, so the next call tries again.
   */
  async holdings(address: string): Promise<Holdings> {
    const cached = this.#held.get(address);
    if (cached) return cached;
    const read = this.#registry.holdings(address).catch((error: unknown) => {
      this.#held.delete(address);
      throw chainError(error);
    });
    this.#held.set(address, read);
    return read;
  }

  get networkPassphrase(): string {
    return this.#passphrase;
  }

  async #config(): Promise<RegistryConfig> {
    try {
      return await this.#registry.config();
    } catch (error) {
      throw chainError(error);
    }
  }

  /** The signed-in person's Stellar account, if they signed in with one. */
  async #stellarAccount(session: Session): Promise<string | null> {
    const { rows } = await this.#db.query<{ subject: string }>("select subject from identities where user_id = $1 and provider = 'stellar'", [session.userId]);
    return rows[0]?.subject ?? null;
  }

  /** The signed-in person's ready passkey wallet, if they have one. */
  async #passkeyWallet(session: Session): Promise<string | null> {
    const { rows } = await this.#db.query<{ contract_id: string }>("select contract_id from passkey_wallets where user_id = $1 and status = 'ready'", [session.userId]);
    return rows[0]?.contract_id ?? null;
  }

  /** Whether the signed-in person controls `account` (their Stellar sign-in or their passkey wallet). */
  async #holds(session: Session, account: string): Promise<boolean> {
    return (await this.#stellarAccount(session)) === account || (await this.#passkeyWallet(session)) === account;
  }

  /** The account this organization pays payroll from, once it has one, and only if the signed-in person controls it. */
  async #employerAccount(session: Session): Promise<string | null> {
    const { rows } = await this.#db.query<{ employer_account: string | null }>("select employer_account from organizations where id = $1", [session.organizationId]);
    const account = rows[0]?.employer_account ?? null;
    return account && (await this.#holds(session, account)) ? account : null;
  }

  /**
   * Every business is its own employer on the shared registry: it invites its
   * payees and pays them from its own account, and the contract refuses a run
   * that names anyone else's payee. That account is the signed-in person's
   * Stellar sign-in (or, without one, their passkey wallet), fixed the first
   * time the business uses payroll. Individual accounts are refused.
   */
  async employer(session: Session, o: { setUp?: boolean } = {}): Promise<RegistryConfig & { readonly account: string }> {
    const kind = await this.#db.query<{ kind: string | null; employer_account: string | null }>("select kind, employer_account from organizations where id = $1", [session.organizationId]);
    const org = kind.rows[0];
    if (org?.kind === "individual") throw new ApiError("forbidden", "payroll is for business accounts; switch to a business account in Settings");
    let account = org?.employer_account ?? null;
    if (account) {
      if (!(await this.#holds(session, account))) throw new ApiError("forbidden", `this business pays payroll from ${account}; sign in with that account to run it`);
    } else {
      // Until a business invites or pays, only a business account counts as an employer.
      if (!o.setUp && org?.kind !== "business") throw new ApiError("forbidden", "this account doesn't run payroll; choose a business account in Settings to run it");
      const candidate = (await this.#stellarAccount(session)) ?? (await this.#passkeyWallet(session));
      if (!candidate) throw new ApiError("forbidden", "payroll needs an account to pay from: connect a Stellar wallet or make a passkey wallet first");
      // Reads don't make anyone an employer: only an invite or a run does.
      if (!o.setUp) return { ...(await this.#config()), account: candidate };
      try {
        const set = await this.#db.query<{ employer_account: string }>(
          "update organizations set employer_account = coalesce(employer_account, $2) where id = $1 returning employer_account",
          [session.organizationId, candidate],
        );
        account = set.rows[0]?.employer_account ?? candidate;
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new ApiError("forbidden", `${candidate} already pays payroll for another business`);
        throw error;
      }
      if (!(await this.#holds(session, account))) throw new ApiError("forbidden", `this business pays payroll from ${account}; sign in with that account to run it`);
    }
    return { ...(await this.#config()), account };
  }

  /**
   * The account the organization pays payroll from: the one it uses, or for a
   * business that hasn't run payroll yet, the one it would (so it can fund it
   * first). Forbidden for anyone else. Never fixes one.
   */
  async payrollAccount(session: Session): Promise<string> {
    return (await this.employer(session)).account;
  }

  /** Whether the signed-in person runs payroll for their organization (without setting it up). */
  async isEmployer(session: Session): Promise<boolean> {
    return (await this.#employerAccount(session)) !== null;
  }

  // ------------------------------------------------------------- payees

  async #banks(refs: readonly string[]): Promise<Map<string, BankAccount>> {
    const wanted = [...new Set(refs.filter((r) => r !== ZERO_BANK_REF))];
    if (wanted.length === 0) return new Map();
    const { rows } = await this.#db.query("select * from bank_accounts where bank_ref = any($1)", [wanted]);
    return new Map(rows.map((r: Record<string, unknown>) => [String(r["bank_ref"]), toBank(r)]));
  }

  /** A contract read reused for CHAIN_READ_TTL_MS; a failed read is not kept. */
  #cachedRead<T>(key: string, read: () => Promise<T>): Promise<T> {
    const now = this.#now().getTime();
    const hit = this.#chainReads.get(key);
    if (hit && now - hit.at < CHAIN_READ_TTL_MS) return hit.value as Promise<T>;
    if (this.#chainReads.size > 5_000) this.#chainReads.clear();
    const value = read();
    this.#chainReads.set(key, { at: now, value });
    value.catch(() => {
      if (this.#chainReads.get(key)?.value === value) this.#chainReads.delete(key);
    });
    return value;
  }

  #cachedPayee(id: number): Promise<ChainPayee | null> {
    return this.#cachedRead(`payee:${id}`, () => this.#registry.payee(id));
  }

  /** Forgets cached reads of a payee after a change to it landed. */
  #forget(payeeId: number | null): void {
    if (payeeId === null) return;
    this.#chainReads.delete(`payee:${payeeId}`);
    this.#chainReads.delete(`destination:${payeeId}`);
  }

  async #view(payee: ChainPayee): Promise<PayeeView> {
    const destination = payee.accepted ? await this.#cachedRead(`destination:${payee.id}`, () => this.#registry.destination(payee.id)) : null;
    const bank = destination ? ((await this.#banks([destination.bankRef])).get(destination.bankRef) ?? null) : null;
    return { payee, destination, bank };
  }

  /**
   * The business's own payees for its employer; for anyone else, the payees
   * they own (from any business). Payee ids run 1, 2, 3, ... across every
   * business and are never deleted.
   */
  async listPayees(session: Session): Promise<PayeeView[]> {
    // A business that runs payroll can also be someone else's payee, and a passkey wallet can own
    // payees: list the payees this organization employs and the ones the signed-in person owns.
    const employer = await this.#employerAccount(session);
    const own = [await this.#stellarAccount(session), await this.#passkeyWallet(session)].filter((a): a is string => a !== null);
    if (!employer && own.length === 0) return [];
    const found: ChainPayee[] = [];
    try {
      for (let start = 1; start <= MAX_PAYEES_LISTED; start += 10) {
        const batch = await Promise.all(Array.from({ length: 10 }, (_, i) => this.#cachedPayee(start + i)));
        let ended = false;
        for (const p of batch) {
          if (p === null) {
            ended = true;
            break;
          }
          found.push(p);
        }
        if (ended) break;
      }
      const mine = found.filter((p) => (employer !== null && p.employer === employer) || own.includes(p.owner));
      return await mapLimit(mine, 8, (p) => this.#view(p));
    } catch (error) {
      throw chainError(error);
    }
  }

  /** One payee, for the employer or the payee's owner. */
  async payee(session: Session, id: number): Promise<PayeeView> {
    let payee: ChainPayee | null;
    try {
      payee = await this.#cachedPayee(id);
    } catch (error) {
      throw chainError(error);
    }
    if (!payee) throw new ApiError("not_found", "no such payee");
    const employer = await this.#employerAccount(session);
    const owns = (await this.#stellarAccount(session)) === payee.owner || (await this.#passkeyWallet(session)) === payee.owner;
    if (payee.employer !== employer && !owns) throw new ApiError("not_found", "no such payee");
    try {
      return await this.#view(payee);
    } catch (error) {
      throw chainError(error);
    }
  }

  /** An invite for the business to sign with its own account. The payee earns nothing until its owner accepts with a destination. */
  async prepareInvite(session: Session, input: { owner: string; kind: "human" | "agent"; agent: string | null }): Promise<PreparedTx> {
    const config = await this.employer(session, { setUp: true });
    if (!isAddress(input.owner)) throw new ApiError("invalid_request", "owner must be a G... or C... Stellar address");
    if (input.kind === "agent") {
      if (input.agent === null || !isAddress(input.agent)) throw new ApiError("invalid_request", "an agent payee needs an agent G... or C... address");
      if (input.agent === input.owner) throw new ApiError("invalid_request", "the agent address must differ from the owner, who keeps control of the destination");
    } else if (input.agent !== null) {
      throw new ApiError("invalid_request", "a person payee has no agent address");
    }
    const prepared = await this.#prepare({
      source: config.account,
      method: "invite_payee",
      args: [scv.address(config.account), scv.address(input.owner), payeeKind(input.kind === "agent" ? "Agent" : "Human"), optionAddress(input.agent)],
      maxTime: new Date(this.#now().getTime() + ADMIN_TX_TTL_MS),
    });
    return this.#insertTx(this.#db, { session, kind: "invite_payee", source: config.account, prepared });
  }

  /**
   * Ends or restores a payee's place on this business's payroll, for the
   * business to sign with its own account (the contract's `remove_payee` and
   * `reinvite_payee`, both employer-only). Removing stops future pay and keeps
   * every past receipt and payslip. Inviting back leaves the payee unpaid until
   * its owner accepts again and chooses the destination themselves; the
   * business never sets or keeps one for them.
   */
  async prepareMembership(session: Session, payeeId: number, action: "remove" | "reinvite"): Promise<PreparedTx> {
    const config = await this.employer(session);
    let payee: ChainPayee | null;
    try {
      payee = await this.#cachedPayee(payeeId);
    } catch (error) {
      throw chainError(error);
    }
    // Another business's payee looks the same as one that doesn't exist.
    if (!payee || payee.employer !== config.account) throw new ApiError("not_found", "no such payee");
    const removed = payee.accepted && !payee.active;
    if (action === "remove" && removed) throw new ApiError("payee_state", "this payee is already removed");
    if (action === "reinvite" && !removed) throw new ApiError("payee_state", "only a removed payee can be invited back");
    const method = action === "remove" ? "remove_payee" : "reinvite_payee";
    const prepared = await this.#prepare({
      source: config.account,
      method,
      args: [scv.u32(payeeId)],
      maxTime: new Date(this.#now().getTime() + ADMIN_TX_TTL_MS),
    });
    return this.#insertTx(this.#db, { session, kind: method, source: config.account, prepared, payeeId });
  }

  /**
   * Registers a bank account with the anchor, which checks the name and
   * returns the account's on-chain bank_ref. Payees use the bank_ref in their
   * destination; only the masked number is kept here.
   */
  async registerBankAccount(input: { bankCode: string; accountNumber: string }): Promise<BankAccount> {
    let account;
    try {
      account = await this.#anchor.registerBankAccount(input);
    } catch (error) {
      throw fromAnchor(error);
    }
    const { rows } = await this.#db.query(
      `insert into bank_accounts (bank_ref, bank_code, bank_name, account_masked, account_name) values ($1, $2, $3, $4, $5)
       on conflict (bank_ref) do update set bank_code = excluded.bank_code, bank_name = excluded.bank_name,
         account_masked = excluded.account_masked, account_name = excluded.account_name, updated_at = now()
       returning *`,
      [account.bankRef, account.bankCode, account.bankName, account.accountMasked, account.accountName],
    );
    return toBank(rows[0] as Record<string, unknown>);
  }

  /**
   * A destination for the payee's owner to sign: accepting an invite, or
   * changing where their pay goes. Only the owner, signed in with the owner
   * account, gets one, and only the owner's signature makes it valid on-chain.
   */
  async prepareDestination(
    session: Session,
    payeeId: number,
    mode: "accept" | "change",
    input: { nairaBps: number; usdcWallet: string; bankRef: string | null },
  ): Promise<PreparedTx> {
    let payee: ChainPayee | null;
    try {
      payee = await this.#registry.payee(payeeId);
    } catch (error) {
      throw chainError(error);
    }
    if (!payee) throw new ApiError("not_found", "no such payee");
    const account = await this.#stellarAccount(session);
    if (account !== payee.owner) throw new ApiError("forbidden", "only the payee's owner can choose where their pay goes; sign in with the owner's Stellar account");
    if (mode === "accept" && payee.accepted) throw new ApiError("invalid_request", "this invite was already accepted; change the destination instead");
    if (mode === "change" && !payee.accepted) throw new ApiError("payee_not_ready", "accept the invite first");
    if (mode === "change" && !payee.active) throw new ApiError("payee_not_ready", "this payee was removed by the employer");

    if (!Number.isInteger(input.nairaBps) || input.nairaBps < 0 || input.nairaBps > 10_000) throw new ApiError("invalid_request", "naira_bps must be between 0 and 10000");
    if (!isAddress(input.usdcWallet)) throw new ApiError("invalid_request", "usdc_wallet must be a G... or C... Stellar address");
    let bankRef = input.bankRef;
    if (input.nairaBps > 0) {
      if (bankRef === null || !HEX32.test(bankRef)) throw new ApiError("invalid_request", "a destination with a naira share needs the bank_ref of a registered bank account");
      if (!(await this.#banks([bankRef])).has(bankRef)) throw new ApiError("bank_account_unknown", "register this bank account first with POST /v1/bank-accounts");
    } else {
      if (bankRef !== null && !HEX32.test(bankRef)) throw new ApiError("invalid_request", "bank_ref must be 64 hex characters");
      bankRef ??= ZERO_BANK_REF;
    }

    const prepared = await this.#prepare({
      source: payee.owner,
      method: mode === "accept" ? "accept_invite" : "set_destination",
      args: [scv.u32(payeeId), destinationScVal({ nairaBps: input.nairaBps, usdcWallet: input.usdcWallet, bankRef: Buffer.from(bankRef, "hex") })],
      maxTime: new Date(this.#now().getTime() + ADMIN_TX_TTL_MS),
    });
    return this.#insertTx(this.#db, { session, kind: mode === "accept" ? "accept_invite" : "set_destination", source: payee.owner, prepared, payeeId });
  }

  /**
   * Funds a payout from the signed-in person's passkey wallet: one USDC transfer
   * of exactly the payout's amount to its muxed deposit address, for the passkey
   * to sign (the relayer pays the fee). The anchor sees it like any deposit, by
   * that address. The wallet's own spending limit applies. It must land before
   * the payout's funds deadline, or the anchor refunds it.
   */
  async prepareFundPayout(session: Session, payout: Pick<Payout, "id" | "status" | "depositAddress" | "totalUsdc" | "fundsDeadline">): Promise<PreparedTx> {
    const { rows } = await this.#db.query<{ contract_id: string }>("select contract_id from passkey_wallets where user_id = $1 and status = 'ready'", [session.userId]);
    const wallet = rows[0]?.contract_id;
    if (!wallet) throw new ApiError("not_found", "this account has no passkey wallet");
    if (payout.status !== "awaiting_funds") throw new ApiError("invalid_request", `this payout is ${payout.status}, not waiting for funds`);
    // Leave a minute for the deposit to be seen before the deadline.
    const latest = payout.fundsDeadline.getTime() - 60_000;
    const now = this.#now().getTime();
    if (latest <= now) throw new ApiError("invalid_request", "this payout's funds deadline has passed; create a new one");
    if (!StrKey.isValidMed25519PublicKey(payout.depositAddress)) throw new Error(`payout ${payout.id} has no muxed deposit address`);
    const { token } = await this.#config();
    const prepared = await this.#prepare({
      source: wallet,
      contractId: token,
      method: "transfer",
      args: [scv.address(wallet), scv.address(payout.depositAddress), scv.i128(payout.totalUsdc)],
      maxTime: new Date(Math.min(now + ADMIN_TX_TTL_MS, latest)),
    });
    return this.#insertTx(this.#db, { session, kind: "fund_payout", source: wallet, prepared });
  }

  /**
   * A new spending limit for the signed-in person's passkey wallet, for their
   * passkey to sign. The limit caps the USDC the wallet itself sends in a day;
   * only the owner passkey can change it.
   */
  async prepareWalletLimit(session: Session, spendingLimit: bigint): Promise<PreparedTx> {
    const { rows } = await this.#db.query<{ contract_id: string }>("select contract_id from passkey_wallets where user_id = $1 and status = 'ready'", [session.userId]);
    const wallet = rows[0]?.contract_id;
    if (!wallet) throw new ApiError("not_found", "this account has no passkey wallet");
    const prepared = await this.#prepare({
      source: wallet,
      contractId: wallet,
      method: "set_treasury_limit",
      args: [scv.i128(spendingLimit)],
      maxTime: new Date(this.#now().getTime() + ADMIN_TX_TTL_MS),
    });
    return this.#insertTx(this.#db, { session, kind: "set_wallet_limit", source: wallet, prepared });
  }

  /**
   * A payroll rule for the current registry, for a passkey wallet made when PayLine ran an earlier
   * one (its rules name that registry, so the wallet refuses calls on this one). The wallet calls
   * `add_context_rule` on itself, which only its owner passkey can approve (the admin rule); the
   * new rule has that owner as its only signer, like the original payroll rule.
   */
  async prepareWalletRegistry(session: Session): Promise<PreparedTx> {
    const { rows } = await this.#db.query<{ contract_id: string; rules: { registry?: string } | null }>(
      "select contract_id, rules from passkey_wallets where user_id = $1 and status = 'ready'",
      [session.userId],
    );
    const wallet = rows[0]?.contract_id;
    if (!wallet) throw new ApiError("not_found", "this account has no passkey wallet");
    const registry = this.#registry.contractId;
    if (rows[0]?.rules?.registry === registry) throw new ApiError("invalid_request", "this wallet already pays through the current registry");
    let owner;
    try {
      owner = await this.#registry.walletOwner(wallet);
    } catch (error) {
      throw chainError(error);
    }
    const prepared = await this.#prepare({
      source: wallet,
      contractId: wallet,
      method: "add_context_rule",
      args: [
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CallContract"), scv.address(registry)]),
        scv.string("payroll"),
        xdr.ScVal.scvVoid(),
        xdr.ScVal.scvVec([owner]),
        xdr.ScVal.scvMap([]),
      ],
      maxTime: new Date(this.#now().getTime() + ADMIN_TX_TTL_MS),
    });
    return this.#insertTx(this.#db, { session, kind: "connect_wallet_registry", source: wallet, prepared });
  }

  // ---------------------------------------------------------------- runs

  /**
   * Previews a run: reads every payee's destination, splits each gross amount,
   * adds the fee on top, gets a firm anchor quote for each naira share, and
   * builds one unsigned run_payroll transaction per 50 payees for the treasury
   * to sign. Each transaction names the destinations it expects, so the
   * contract refuses it if an owner changed theirs in between.
   */
  async preview(session: Session, lines: readonly RunLine[]): Promise<PayrollRun> {
    const config = await this.employer(session, { setUp: true });
    if (lines.length === 0 || lines.length > MAX_RUN_LEGS) throw new ApiError("invalid_request", `a run pays 1 to ${MAX_RUN_LEGS} payees`);
    const seen = new Set<number>();
    for (const l of lines) {
      if (seen.has(l.payeeId)) throw new ApiError("invalid_request", `payee ${l.payeeId} appears twice`);
      seen.add(l.payeeId);
      if (l.grossUsdc <= 0n) throw new ApiError("invalid_amount", `payee ${l.payeeId}: gross_usdc must be more than 0`);
    }

    // 1. Who is ready, and where their money goes.
    let views: { payee: ChainPayee | null; destination: ChainDestination | null }[];
    try {
      views = await mapLimit(lines, 8, async (l) => {
        const payee = await this.#registry.payee(l.payeeId);
        const destination = payee?.accepted && payee.active ? await this.#registry.destination(l.payeeId) : null;
        return { payee, destination };
      });
    } catch (error) {
      throw chainError(error);
    }
    const notReady = lines
      .map((l, i) => {
        const v = views[i];
        if (!v?.payee || v.payee.employer !== config.account) return `${l.payeeId} (no such payee)`;
        if (!v.payee.accepted) return `${l.payeeId} (invite not accepted)`;
        if (!v.payee.active) return `${l.payeeId} (removed)`;
        if (!v.destination) return `${l.payeeId} (no destination)`;
        return null;
      })
      .filter((x): x is string => x !== null);
    if (notReady.length) throw new ApiError("payee_not_ready", `these payees cannot be paid yet: ${notReady.join(", ")}`);

    // 2. Split and fee, in integers. The fee is its own line on top of gross.
    const planned = lines.map((l, i) => {
      const v = views[i] as { payee: ChainPayee; destination: ChainDestination };
      const { nairaLegUsdc, usdcLeg } = splitGross(l.grossUsdc, v.destination.nairaBps);
      return { line: l, position: i, payee: v.payee, destination: v.destination, nairaLegUsdc, usdcLeg, feeUsdc: feeFor(l.grossUsdc, config.feeBps) };
    });
    const sum = (f: (p: (typeof planned)[number]) => bigint) => planned.reduce((a, p) => a + f(p), 0n);
    const gross = sum((p) => p.line.grossUsdc);
    const fee = sum((p) => p.feeUsdc);
    const naira = sum((p) => p.nairaLegUsdc);
    let balance: bigint;
    try {
      balance = await this.#registry.balance(config.account);
    } catch (error) {
      // The token refuses a balance read for an account that isn't funded yet or has no USDC trustline.
      if (error instanceof ContractRefused) throw new ApiError("treasury_short", `${config.account} can't hold USDC yet: fund it with XLM and add a USDC trustline, then add USDC`);
      throw chainError(error);
    }
    if (balance < gross + fee) {
      throw new ApiError("treasury_short", `the treasury holds ${balance} USDC units; this run needs ${gross + fee} (gross ${gross} plus fee ${fee})`);
    }

    // 3. A firm quote for each naira share.
    const quotes = await mapLimit(planned, 4, async (p): Promise<AnchorPayrollQuote | null> => {
      if (p.nairaLegUsdc === 0n) return null;
      try {
        const q = await this.#anchor.createPayrollQuote({ sellUsdc: p.nairaLegUsdc, bankRef: p.destination.bankRef });
        if (q.sellUsdc !== p.nairaLegUsdc || q.bankRef !== p.destination.bankRef) throw new ApiError("upstream_error", `the anchor quoted payee ${p.payee.id} for a different amount or account`);
        return q;
      } catch (error) {
        if (error instanceof AnchorError && !error.transient && error.code === "invalid_amount") {
          throw new ApiError("invalid_amount", `payee ${p.payee.id}: the naira share is outside the anchor's limits (${error.message})`);
        }
        if (error instanceof AnchorError && !error.transient && error.code === "unknown_bank_account") {
          throw new ApiError("bank_account_unknown", `payee ${p.payee.id}: the anchor does not know this bank account; the owner should register it again`);
        }
        throw fromAnchor(error);
      }
    });
    const firm = quotes.filter((q): q is AnchorPayrollQuote => q !== null);
    let referenceRate: bigint;
    let referenceDate: string;
    if (firm.length) {
      const first = firm[0] as AnchorPayrollQuote;
      if (firm.some((q) => q.referenceRate !== first.referenceRate || q.referenceDate !== first.referenceDate)) {
        throw new ApiError("anchor_unavailable", "the CBN reference rate changed while quoting; preview again");
      }
      referenceRate = first.referenceRate;
      referenceDate = first.referenceDate;
    } else {
      try {
        const r = await this.#referenceRate();
        referenceRate = r.rate;
        referenceDate = r.rateDate;
      } catch {
        throw new ApiError("upstream_error", "the CBN reference rate is unavailable; try again");
      }
    }
    const now = this.#now().getTime();
    const earliest = firm.length ? Math.min(...firm.map((q) => q.expiresAt.getTime())) : now + ADMIN_TX_TTL_MS + QUOTE_MARGIN_MS;
    const maxTime = new Date(earliest - QUOTE_MARGIN_MS);
    if (maxTime.getTime() - now < MIN_SIGNING_WINDOW_MS) throw new ApiError("anchor_unavailable", "the anchor's quotes expire too soon to sign; try again");

    // 4. One unsigned transaction per chunk of 50 payees.
    const runId = newRunId();
    const legs = planned.map((p, i) => ({ ...p, chunk: Math.floor(p.position / CHUNK_SIZE), quote: quotes[i] ?? null }));
    const chunks: (typeof legs)[] = [];
    for (const leg of legs) (chunks[leg.chunk] ??= []).push(leg);
    const dateNumber = Number(referenceDate.replaceAll("-", ""));
    const prepared: PreparedTransaction[] = [];
    for (const [chunk, chunkLegs] of chunks.entries()) {
      prepared.push(
        await this.#prepare({
          source: config.account,
          method: "run_payroll",
          args: [
            scv.address(config.account),
            scv.u64(runId),
            scv.u32(chunk),
            xdr.ScVal.scvVec(
              chunkLegs.map((l) =>
                payrollLeg({
                  payeeId: l.payee.id,
                  grossUsdc: l.line.grossUsdc,
                  expectedNairaBps: l.destination.nairaBps,
                  expectedBankRef: Buffer.from(l.destination.bankRef, "hex"),
                  expectedUsdcWallet: l.destination.usdcWallet,
                  ngnOut: l.quote?.amountKobo ?? 0n,
                  quoteId: l.quote?.id ?? "",
                }),
              ),
            ),
            scv.i128(referenceRate),
            scv.u32(dateNumber),
          ],
          maxTime,
          // Chunk n follows chunk n-1 from the treasury, so the treasury signs them together and they are sent in order.
          sequenceOffset: chunk,
        }),
      );
    }

    // 5. Keep it all, together.
    const id = newId("pr");
    await withTransaction(this.#db, async (client) => {
      await client.query(
        `insert into payroll_runs (id, organization_id, created_by, run_id, reference_rate, reference_date, gross_usdc, fee_usdc, total_usdc,
           naira_usdc, usdc_usdc, ngn_out, legs, chunks)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          id,
          session.organizationId,
          session.userId,
          runId.toString(),
          referenceRate.toString(),
          referenceDate,
          gross.toString(),
          fee.toString(),
          (gross + fee).toString(),
          naira.toString(),
          (gross - naira).toString(),
          firm.reduce((a, q) => a + q.amountKobo, 0n).toString(),
          legs.length,
          chunks.length,
        ],
      );
      for (const l of legs) {
        await client.query(
          `insert into payroll_legs (run_id, payee_id, position, chunk, owner, kind, naira_bps, bank_ref, usdc_wallet, gross_usdc, naira_leg_usdc,
             usdc_leg, fee_usdc, ngn_out, quote_id, quote_expires_at, executed_rate, gap_bps)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
          [
            id,
            l.payee.id,
            l.position,
            l.chunk,
            l.payee.owner,
            l.payee.kind,
            l.destination.nairaBps,
            l.destination.bankRef,
            l.destination.usdcWallet,
            l.line.grossUsdc.toString(),
            l.nairaLegUsdc.toString(),
            l.usdcLeg.toString(),
            l.feeUsdc.toString(),
            (l.quote?.amountKobo ?? 0n).toString(),
            l.quote?.id ?? null,
            l.quote?.expiresAt ?? null,
            l.quote?.executedRate.toString() ?? null,
            l.quote?.gapBps ?? null,
          ],
        );
      }
      for (const [chunk, p] of prepared.entries()) {
        await this.#insertTx(client, { session, kind: "run_payroll", source: config.account, prepared: p, payrollRunId: id, chunk });
      }
    });
    return this.getRun(session, id);
  }

  async listRuns(session: Session): Promise<PayrollRun[]> {
    await this.employer(session);
    const { rows } = await this.#db.query<{ id: string }>("select id from payroll_runs where organization_id = $1 order by created_at desc, id desc limit 20", [
      session.organizationId,
    ]);
    return mapLimit(rows, 4, (r) => this.#run(session.organizationId, r.id, { anchorMaxAgeMs: LIST_ANCHOR_TTL_MS }));
  }

  async getRun(session: Session, id: string): Promise<PayrollRun> {
    await this.employer(session);
    return this.#run(session.organizationId, id);
  }

  // ------------------------------------------------------------ payslips

  /**
   * Payslips: legs of runs that landed on Stellar. The employer sees every
   * payee's; anyone else sees only legs paid to payees they own (a Stellar
   * sign-in with the payee's owner account), agent payees included.
   * Newest first. The cursor is the last payslip's id.
   */
  async listPayslips(session: Session, q: { payeeId?: number; cursor?: string; limit?: number } = {}): Promise<{ data: Payslip[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(q.limit ?? 25, 1), PAYSLIPS_PAGE_MAX);
    const scope = await this.#payslipScope(session);
    if (!scope) return { data: [], nextCursor: null };
    let after: { runId: string; position: number } | null = null;
    if (q.cursor !== undefined) {
      const bad = new ApiError("invalid_request", "cursor is not a payslip id from this list");
      let key: [string, number];
      try {
        key = splitPayslipId(q.cursor);
      } catch {
        throw bad;
      }
      const found = await this.#db.query<{ position: number }>("select position from payroll_legs where run_id = $1 and payee_id = $2", key);
      const position = found.rows[0]?.position;
      if (position === undefined) throw bad;
      after = { runId: key[0], position };
    }
    const { rows } = await this.#db.query<{ run_id: string; payee_id: string; organization_id: string }>(
      `select l.run_id, l.payee_id, r.organization_id
       from payroll_legs l
       join payroll_runs r on r.id = l.run_id
       join prepared_txs t on t.payroll_run_id = l.run_id and t.chunk = l.chunk and t.status = 'succeeded'
       where (r.organization_id = $1 or l.owner = any($6::text[]))
         and ($2::bigint is null or l.payee_id = $2)
         and ($3::text is null or (l.run_id, l.position) < ($3, $4))
       order by l.run_id desc, l.position desc
       limit $5`,
      [scope.employer ? session.organizationId : null, q.payeeId ?? null, after?.runId ?? null, after?.position ?? 0, limit + 1, scope.owners],
    );
    const page = rows.slice(0, limit);
    const runs = new Map<string, PayrollRun>();
    const wanted = [...new Map(page.map((r) => [r.run_id, r.organization_id])).entries()];
    await mapLimit(wanted, 4, async ([runId, org]) => runs.set(runId, await this.#run(org, runId)));
    const data = page.flatMap((r) => {
      const run = runs.get(r.run_id);
      const slip = run ? toPayslip(run, Number(r.payee_id)) : null;
      return slip ? [slip] : [];
    });
    const last = page.at(-1);
    return { data, nextCursor: rows.length > limit && last ? payslipId(last.run_id, Number(last.payee_id)) : null };
  }

  /** One payslip with its receipt read back from the contract. */
  async getPayslip(session: Session, id: string): Promise<{ payslip: Payslip; proof: PayslipProof }> {
    const [runId, payeeId] = splitPayslipId(id);
    const scope = await this.#payslipScope(session);
    const notFound = new ApiError("not_found", "no such payslip");
    if (!scope) throw notFound;
    const { rows } = await this.#db.query<{ organization_id: string }>(
      `select r.organization_id
       from payroll_legs l
       join payroll_runs r on r.id = l.run_id
       join prepared_txs t on t.payroll_run_id = l.run_id and t.chunk = l.chunk and t.status = 'succeeded'
       where l.run_id = $1 and l.payee_id = $2 and (r.organization_id = $3 or l.owner = any($4::text[]))`,
      [runId, payeeId, scope.employer ? session.organizationId : null, scope.owners],
    );
    const org = rows[0]?.organization_id;
    if (!org) throw notFound;
    const payslip = toPayslip(await this.#run(org, runId), payeeId);
    if (!payslip) throw notFound;
    return { payslip, proof: await this.#proof(payslip) };
  }

  /**
   * Whose payslips this person sees: every payslip of the business they run payroll for, and their
   * own as a payee (as their Stellar sign-in or passkey wallet), whoever paid them.
   */
  async #payslipScope(session: Session): Promise<{ employer: boolean; owners: string[] } | null> {
    const employer = await this.isEmployer(session);
    const owners = [await this.#stellarAccount(session), await this.#passkeyWallet(session)].filter((a): a is string => a !== null);
    return employer || owners.length > 0 ? { employer, owners } : null;
  }

  async #proof(p: Payslip): Promise<PayslipProof> {
    const none = (state: PayslipProofState, message: string): PayslipProof => ({ state, receipt: null, mismatches: [], message });
    if (!this.#receipts) return none("unavailable", "this server does not read receipts from Stellar");
    let chain: ChainReceipt | null;
    try {
      chain = await this.#receipts.payrollReceipt(p.chainRunId, p.leg.payeeId);
    } catch (error) {
      if (error instanceof ChainUnavailable) return none("unavailable", "Stellar RPC could not be read just now; try again shortly");
      throw error;
    }
    // The run's transaction landed, so its receipt must be there; a missing one means a wrong contract or RPC.
    if (!chain) return none("not_written", "the contract has no receipt for this payee in this run");
    const mismatches = comparePayslip(p, chain);
    return { state: mismatches.length ? "mismatch" : "verified", receipt: chain, mismatches, message: null };
  }

  /** The employer's treasury: the account that signs payroll and its USDC. */
  async treasury(session: Session): Promise<Treasury> {
    const config = await this.employer(session);
    try {
      return { account: config.account, usdcBalance: await this.#registry.balance(config.account), usdcReady: true, feeBps: config.feeBps };
    } catch (error) {
      // A new wallet (Albedo, Freighter) that isn't funded yet or has no USDC trustline holds nothing.
      // That is a state to show, not a server error.
      if (error instanceof ContractRefused) return { account: config.account, usdcBalance: 0n, usdcReady: false, feeBps: config.feeBps };
      throw chainError(error);
    }
  }

  /**
   * A run as stored, with its legs' statuses from the anchor. Reads only: an
   * unsigned transaction past its time shows as expired here, and the worker
   * records that (no write on every read).
   */
  async #run(organizationId: string, id: string, o: { anchorMaxAgeMs?: number } = {}): Promise<PayrollRun> {
    const runs = await this.#db.query("select *, to_char(reference_date, 'YYYY-MM-DD') as reference_day from payroll_runs where id = $1 and organization_id = $2", [
      id,
      organizationId,
    ]);
    const run = runs.rows[0] as Record<string, unknown> | undefined;
    if (!run) throw new ApiError("not_found", "no such payroll run");
    const legRows = (await this.#db.query("select * from payroll_legs where run_id = $1 order by position", [id])).rows as Record<string, unknown>[];
    const txs = (await this.#db.query("select * from prepared_txs where payroll_run_id = $1 order by chunk", [id])).rows.map((r) => this.#effective(toTx(r)));
    const chunkStatus = new Map(txs.map((t) => [t.chunk, t.status]));
    const runId = BigInt(String(run["run_id"]));

    let anchorLegs = new Map<number, AnchorPayrollLeg>();
    const settledNaira = legRows.some((l) => l["quote_id"] !== null && chunkStatus.get(Number(l["chunk"])) === "succeeded");
    if (settledNaira) {
      try {
        anchorLegs = new Map((await this.#anchorLegs(runId, o.anchorMaxAgeMs ?? 0)).map((l) => [l.payeeId, l]));
      } catch (error) {
        if (!(error instanceof AnchorError)) throw error;
        this.#log(`payroll ${id}: anchor unavailable for leg statuses: ${error.message}`);
      }
    }
    const banks = await this.#banks(legRows.map((l) => String(l["bank_ref"])));

    const legs = legRows.map((l): RunLeg => {
      const payeeId = Number(l["payee_id"]);
      const quoteId = (l["quote_id"] as string | null) ?? null;
      const tx = chunkStatus.get(Number(l["chunk"])) ?? "failed";
      const a = quoteId ? anchorLegs.get(payeeId) : undefined;
      let status: LegStatus;
      if (tx === "prepared") status = "awaiting_signature";
      else if (tx === "submitting" || tx === "pending") status = "in_progress";
      else if (tx === "failed" || tx === "expired") status = tx;
      else if (!quoteId) status = "paid";
      else status = a && a.quoteId === quoteId ? ANCHOR_LEG[a.status] : "settling";
      const anchorFinal = a !== undefined && a.quoteId === quoteId && ANCHOR_FINAL.has(a.status);
      const bankRef = String(l["bank_ref"]);
      return {
        payeeId,
        position: Number(l["position"]),
        chunk: Number(l["chunk"]),
        owner: String(l["owner"]),
        kind: l["kind"] as "human" | "agent",
        nairaBps: Number(l["naira_bps"]),
        bankRef,
        usdcWallet: String(l["usdc_wallet"]),
        grossUsdc: big(l["gross_usdc"]),
        nairaLegUsdc: big(l["naira_leg_usdc"]),
        usdcLeg: big(l["usdc_leg"]),
        feeUsdc: big(l["fee_usdc"]),
        ngnOut: big(l["ngn_out"]),
        quoteId,
        quoteExpiresAt: (l["quote_expires_at"] as Date | null) ?? null,
        executedRate: l["executed_rate"] === null ? null : big(l["executed_rate"]),
        gapBps: l["gap_bps"] === null ? null : Number(l["gap_bps"]),
        bank: quoteId ? (banks.get(bankRef) ?? null) : null,
        status,
        bankTransferId: a?.bankTransferId ?? null,
        bankReference: a?.bankReference ?? null,
        refundTx: a?.refundTx ?? null,
        failure: a?.failure ?? null,
        final: FINAL_LEG.has(status) || (status === "needs_support" && anchorFinal),
      };
    });

    const config = await this.#config().catch(() => null);
    return {
      id,
      runId,
      status: runStatus(
        txs.map((t) => t.status),
        legs.map((l) => l.status),
      ),
      referenceRate: big(run["reference_rate"]),
      referenceDate: String(run["reference_day"]),
      grossUsdc: big(run["gross_usdc"]),
      feeUsdc: big(run["fee_usdc"]),
      totalUsdc: big(run["total_usdc"]),
      nairaUsdc: big(run["naira_usdc"]),
      usdcUsdc: big(run["usdc_usdc"]),
      ngnOut: big(run["ngn_out"]),
      feeBps: config?.feeBps ?? 0,
      legs,
      transactions: txs,
      createdAt: run["created_at"] as Date,
    };
  }

  // -------------------------------------------------------- transactions

  async #prepare(input: PrepareInput): Promise<PreparedTransaction> {
    try {
      return await this.#registry.prepare(input);
    } catch (error) {
      throw refusedError(error);
    }
  }

  async #insertTx(
    q: Queryable,
    t: { session: Session; kind: TxKind; source: string; prepared: PreparedTransaction; payeeId?: number; payrollRunId?: string; chunk?: number },
  ): Promise<PreparedTx> {
    const { rows } = await q.query(
      `insert into prepared_txs (id, organization_id, created_by, kind, source, tx_hash, envelope_xdr, max_time, payee_id, payroll_run_id, chunk)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       -- The same call built again from the same sequence number has the same hash. That only happens when the
       -- earlier one never ran (an on-chain run uses up the sequence number), so it is the same transaction again.
       on conflict (tx_hash) do update set
         status = case when prepared_txs.status in ('prepared', 'expired', 'failed') then 'prepared' else prepared_txs.status end,
         error = case when prepared_txs.status in ('prepared', 'expired', 'failed') then null else prepared_txs.error end,
         error_code = case when prepared_txs.status in ('prepared', 'expired', 'failed') then null else prepared_txs.error_code end,
         max_time = greatest(prepared_txs.max_time, excluded.max_time),
         updated_at = now()
       where prepared_txs.organization_id = excluded.organization_id and prepared_txs.kind = excluded.kind
       returning *`,
      [
        newId("tx"),
        t.session.organizationId,
        t.session.userId,
        t.kind,
        t.source,
        t.prepared.hash,
        t.prepared.xdr,
        t.prepared.maxTime,
        t.payeeId ?? null,
        t.payrollRunId ?? null,
        t.chunk ?? null,
      ],
    );
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError("invalid_request", "this exact transaction was already prepared elsewhere");
    return toTx(row);
  }

  /** A prepared transaction past its time is expired, whether or not the worker has written that yet. */
  #effective(tx: PreparedTx): PreparedTx {
    return tx.status === "prepared" && tx.maxTime.getTime() < this.#now().getTime() ? { ...tx, status: "expired" } : tx;
  }

  async #anchorLegs(runId: bigint, maxAgeMs: number): Promise<AnchorPayrollLeg[]> {
    const key = runId.toString();
    const now = this.#now().getTime();
    const hit = this.#anchorRuns.get(key);
    if (maxAgeMs > 0 && hit && now - hit.at < maxAgeMs) return hit.legs;
    const legs = await this.#anchor.getPayrollRun(runId);
    if (this.#anchorRuns.size > 1_000) this.#anchorRuns.clear();
    this.#anchorRuns.set(key, { at: now, legs });
    return legs;
  }

  /** The worker's pass over unsigned transactions past their time. */
  async #expirePrepared(organizationId?: string): Promise<void> {
    await this.#db.query(
      `update prepared_txs set status = 'expired', updated_at = now()
       where status = 'prepared' and max_time < $1 and ($2::text is null or organization_id = $2)`,
      [this.#now(), organizationId ?? null],
    );
  }

  async getTransaction(session: Session, id: string): Promise<PreparedTx> {
    const { rows } = await this.#db.query("select * from prepared_txs where id = $1 and organization_id = $2", [id, session.organizationId]);
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError("not_found", "no such transaction");
    return this.#effective(toTx(row));
  }

  /**
   * Sends a signed envelope. It must be exactly the transaction Payline built
   * (same hash), so a signer cannot slip a different call through the API.
   * Sending the same envelope again is safe: the network runs it at most once.
   */
  async submitTransaction(session: Session, id: string, envelope: string): Promise<PreparedTx> {
    const tx = await this.getTransaction(session, id);
    if (StrKey.isValidContract(tx.source)) {
      throw new ApiError("invalid_request", "a passkey wallet signs this transaction's auth entries; send them as auth instead of an envelope");
    }
    let parsed;
    try {
      parsed = TransactionBuilder.fromXDR(envelope, this.#passphrase);
    } catch {
      throw new ApiError("invalid_request", "envelope is not a Stellar transaction envelope (base64 XDR)");
    }
    // Over a plain transaction's fee cap, the signer wraps its signed transaction in a fee bump it pays
    // itself (fee_bump on the prepared transaction). Nobody else may pay, Payline included.
    const bump = parsed instanceof FeeBumpTransaction ? parsed : null;
    const inner = bump ? bump.innerTransaction : (parsed as Transaction);
    const innerHash = Buffer.from(inner.hash()).toString("hex");
    const sentHash = Buffer.from(parsed.hash()).toString("hex");
    if (innerHash !== tx.hash && sentHash !== tx.hash) {
      throw new ApiError("transaction_mismatch", "this envelope is not the transaction Payline prepared; sign the xdr from this transaction unchanged");
    }
    if (bump && (bump.feeSource !== tx.source || bump.signatures.length === 0)) {
      throw new ApiError("invalid_request", "a fee bump must be paid and signed by the transaction's own source");
    }
    if (!bump && needsFeeBump(inner)) {
      throw new ApiError("fee_bump_required", "this transaction's network fee is above what a plain Stellar transaction may carry; wrap the signed transaction in a fee bump paid by the same account, sign that too, and send it");
    }
    if (tx.status === "succeeded" || tx.status === "failed") return tx;
    if (tx.status === "expired" || this.#now() > tx.maxTime) {
      if (tx.status === "prepared") await this.#db.query("update prepared_txs set status = 'expired', updated_at = now() where id = $1 and status = 'prepared'", [id]);
      throw new ApiError("transaction_expired", "this transaction's time window has passed; prepare it again");
    }
    if (inner.signatures.length === 0) throw new ApiError("invalid_request", "the envelope is not signed");

    const claimed = await this.#db.query(
      "update prepared_txs set status = 'submitting', updated_at = now() where id = $1 and status in ('prepared', 'submitting', 'pending') returning id",
      [id],
    );
    if (!claimed.rowCount) return this.getTransaction(session, id);
    // The network knows a fee bump by its own hash: follow that one from now on.
    if (bump && sentHash !== tx.hash) await this.#db.query("update prepared_txs set tx_hash = $2, envelope_xdr = $3, updated_at = now() where id = $1", [id, sentHash, envelope]);
    let result: SubmitResult;
    try {
      result = await this.#registry.submit(envelope);
    } catch (error) {
      // It may or may not have reached the network; the worker finds out by hash.
      await this.#db.query("update prepared_txs set status = 'pending', updated_at = now() where id = $1 and status = 'submitting'", [id]);
      throw chainError(error);
    }
    await this.#record(tx, result);
    return this.getTransaction(session, id);
  }

  /**
   * Sends a call that a passkey wallet signed: `auth` is the prepared
   * transaction's authorization entries with the passkey's signatures added.
   * Each must be exactly the entry Payline prepared (same account, nonce,
   * expiry and call) apart from its signature, so a signer cannot slip a
   * different call through the API. The relayer pays the fee.
   */
  async submitAuthorization(session: Session, id: string, auth: readonly string[]): Promise<PreparedTx> {
    const tx = await this.getTransaction(session, id);
    if (!StrKey.isValidContract(tx.source)) {
      throw new ApiError("invalid_request", "this transaction is signed as a whole; send the signed envelope instead of auth entries");
    }
    if (tx.status === "succeeded" || tx.status === "failed" || tx.status === "submitting" || tx.status === "pending") return tx;
    if (tx.status === "expired" || this.#now() > tx.maxTime) {
      if (tx.status === "prepared") await this.#db.query("update prepared_txs set status = 'expired', updated_at = now() where id = $1 and status = 'prepared'", [id]);
      throw new ApiError("transaction_expired", "this transaction's time window has passed; prepare it again");
    }
    const expected = preparedAuth(tx.xdr, this.#passphrase).auth;
    let signed: xdr.SorobanAuthorizationEntry[];
    try {
      signed = auth.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
    } catch {
      throw new ApiError("invalid_request", "auth must be base64 XDR authorization entries");
    }
    if (signed.length !== expected.length || !signed.every((e, i) => sameEntry(expected[i], e))) {
      throw new ApiError("transaction_mismatch", "these are not the authorization entries Payline prepared; sign each entry from this transaction unchanged");
    }

    const claimed = await this.#db.query("update prepared_txs set status = 'submitting', updated_at = now() where id = $1 and status = 'prepared' returning id", [id]);
    if (!claimed.rowCount) return this.getTransaction(session, id);
    let built = false;
    let result: SubmitResult;
    try {
      result = await this.#registry.sponsor(tx.xdr, signed, async ({ hash, envelope }) => {
        // Counted before it is sent: over the person's daily budget, nothing goes out.
        await this.#chargeRelayer(session, tx.id, envelope);
        await this.#db.query("update prepared_txs set tx_hash = $2, envelope_xdr = $3, updated_at = now() where id = $1", [id, hash, envelope]);
        built = true;
      });
    } catch (error) {
      // Once built it may have reached the network; the worker finds out by its new hash. Before that, nothing was sent.
      await this.#db.query("update prepared_txs set status = $2, updated_at = now() where id = $1 and status = 'submitting'", [id, built ? "pending" : "prepared"]);
      throw chainError(error);
    }
    await this.#record(tx, result);
    return this.getTransaction(session, id);
  }

  /** Counts a sponsored send's maximum fee against the person's and the relayer's 24-hour budgets. */
  async #chargeRelayer(session: Session, txId: string, envelope: string): Promise<void> {
    if (!this.#relayerBudget) return;
    const stroops = BigInt(TransactionBuilder.fromXDR(envelope, this.#passphrase).fee);
    await this.#relayerBudget.charge({ purpose: "call", userId: session.userId, preparedTxId: txId, stroops });
  }

  async #record(tx: PreparedTx, result: SubmitResult): Promise<void> {
    if (result.status === "pending") {
      await this.#db.query("update prepared_txs set status = 'pending', updated_at = now() where id = $1 and status in ('submitting', 'pending')", [tx.id]);
      return;
    }
    if (result.status === "failed") {
      await this.#db.query(
        "update prepared_txs set status = 'failed', error = $2, error_code = $3, updated_at = now() where id = $1 and status in ('submitting', 'pending', 'prepared')",
        [tx.id, result.error.slice(0, 500), result.code ?? failureCode(result.contractError)],
      );
      return;
    }
    let payeeId = tx.payeeId;
    if (tx.kind === "invite_payee" && (typeof result.returnValue === "number" || typeof result.returnValue === "bigint")) payeeId = Number(result.returnValue);
    let registered = tx.kind !== "run_payroll";
    if (tx.kind === "run_payroll") {
      const naira = await this.#db.query("select 1 from payroll_legs where run_id = $1 and chunk = $2 and quote_id is not null limit 1", [tx.payrollRunId, tx.chunk]);
      registered = !naira.rowCount;
    }
    const updated = await this.#db.query(
      `update prepared_txs set status = 'succeeded', ledger = $2, payee_id = $3, anchor_registered = $4, error = null, error_code = null, updated_at = now()
       where id = $1 and status <> 'succeeded' returning id`,
      [tx.id, result.ledger, payeeId, registered],
    );
    if (updated.rowCount && (tx.kind === "invite_payee" || tx.kind === "accept_invite" || tx.kind === "set_destination" || tx.kind === "remove_payee" || tx.kind === "reinvite_payee")) this.#forget(payeeId);
    if (updated.rowCount && !registered) {
      await this.#registerChunk(tx.id).catch((error: unknown) => this.#log(`payroll chunk ${tx.id}: anchor registration will be retried: ${String(error)}`));
    }
  }

  /** Tells the anchor which naira legs of a landed chunk to pay. The anchor pays only after reading each receipt on-chain. */
  async #registerChunk(txId: string): Promise<void> {
    const { rows } = await this.#db.query<{ run_id: string; payroll_run_id: string; chunk: number }>(
      "select r.run_id::text as run_id, t.payroll_run_id, t.chunk from prepared_txs t join payroll_runs r on r.id = t.payroll_run_id where t.id = $1",
      [txId],
    );
    const row = rows[0];
    if (!row) return;
    const legs = await this.#db.query<{ payee_id: string; quote_id: string }>(
      "select payee_id, quote_id from payroll_legs where run_id = $1 and chunk = $2 and quote_id is not null order by position",
      [row.payroll_run_id, row.chunk],
    );
    if (legs.rows.length) {
      await this.#anchor.registerPayrollLegs({
        runId: BigInt(row.run_id),
        chunk: row.chunk,
        legs: legs.rows.map((l) => ({ payeeId: Number(l.payee_id), quoteId: l.quote_id })),
      });
    }
    await this.#db.query("update prepared_txs set anchor_registered = true, updated_at = now() where id = $1", [txId]);
  }

  /** Worker: expires unsigned transactions, follows sent ones to their result, and hands landed chunks to the anchor. */
  async syncDue(): Promise<void> {
    await this.#expirePrepared();
    const now = this.#now();
    const open = await this.#db.query(
      `select * from prepared_txs where (status = 'pending' or (status = 'submitting' and updated_at < $1))
       order by updated_at limit 50`,
      [new Date(now.getTime() - 60_000)],
    );
    for (const tx of open.rows.map(toTx)) {
      let result: SubmitResult;
      try {
        result = await this.#registry.status(tx.hash);
      } catch (error) {
        if (error instanceof ChainUnavailable) return;
        throw error;
      }
      if (result.status === "pending") {
        if (now.getTime() > tx.maxTime.getTime() + EXPIRY_GRACE_MS) {
          await this.#db.query("update prepared_txs set status = 'expired', updated_at = now() where id = $1 and status in ('submitting', 'pending')", [tx.id]);
        }
        continue;
      }
      await this.#record(tx, result);
    }
    const unregistered = await this.#db.query<{ id: string }>(
      "select id from prepared_txs where status = 'succeeded' and kind = 'run_payroll' and not anchor_registered order by updated_at limit 20",
    );
    for (const { id } of unregistered.rows) {
      try {
        await this.#registerChunk(id);
      } catch (error) {
        if (error instanceof AnchorError && error.transient) return;
        this.#log(`payroll chunk ${id}: anchor registration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await this.#closeRuns();
  }

  /**
   * Runs whose every leg has reached a final status are closed once, and those
   * that paid anyone announce payroll_run.settled (outbox: the event and the
   * close in one transaction). Only runs with no transaction still open and
   * every landed chunk handed to the anchor are read.
   */
  async #closeRuns(): Promise<void> {
    const now = this.#now();
    const { rows } = await this.#db.query<{ id: string; organization_id: string }>(
      `select r.id, r.organization_id from payroll_runs r
       where r.closed_at is null and r.next_close_check_at <= $1
         and not exists (select 1 from prepared_txs t where t.payroll_run_id = r.id and t.status in ('prepared', 'submitting', 'pending'))
         and not exists (select 1 from prepared_txs t where t.payroll_run_id = r.id and t.status = 'succeeded' and not t.anchor_registered)
       order by r.next_close_check_at limit 20`,
      [now],
    );
    for (const { id, organization_id: organizationId } of rows) {
      const run = await this.#run(organizationId, id);
      if (!run.legs.every((l) => l.final)) {
        await this.#db.query("update payroll_runs set next_close_check_at = $2 where id = $1", [id, new Date(now.getTime() + CLOSE_CHECK_MS)]);
        continue;
      }
      const landed = run.transactions.some((t) => t.status === "succeeded");
      await withTransaction(this.#db, async (client) => {
        const closed = await client.query("update payroll_runs set closed_at = now() where id = $1 and closed_at is null returning id", [id]);
        if (closed.rowCount && landed) {
          await recordEvent(client, { organizationId, type: "payroll_run.settled", payoutId: null, data: { payroll_run: runBody(run, this.#passphrase) } });
        }
      });
      if (landed) this.#log(`payroll ${id}: every leg is final (${run.status}); payroll_run.settled recorded`);
    }
  }
}


/**
 * True when `signed` is `prepared` with a signature added: same account,
 * nonce, expiry and call, and a signature that is not empty.
 */
function sameEntry(prepared: xdr.SorobanAuthorizationEntry | undefined, signed: xdr.SorobanAuthorizationEntry): boolean {
  if (!prepared) return false;
  let pa, sa;
  try {
    pa = addressAuth(prepared);
    sa = addressAuth(signed);
  } catch {
    return false;
  }
  // Same credentials form too: a V1 signature does not verify against a V2 entry, or the other way round.
  if (!pa || !sa || pa.version !== sa.version) return false;
  const a = pa.credentials;
  const b = sa.credentials;
  return (
    a.address.toXDR("base64") === b.address.toXDR("base64") &&
    a.nonce === b.nonce &&
    a.signatureExpirationLedger === b.signatureExpirationLedger &&
    prepared.rootInvocation.toXDR("base64") === signed.rootInvocation.toXDR("base64") &&
    b.signature.type !== "scvVoid"
  );
}

// ------------------------------------------------------------ payslips

/** A payslip's id: the run's id and the payee id, e.g. `pr_01JF...-3`. */
export function payslipId(runId: string, payeeId: number): string {
  return `${runId}-${payeeId}`;
}

export function splitPayslipId(id: string): [string, number] {
  const m = /^(pr_[0-9A-HJKMNP-TV-Z]{26})-([1-9][0-9]{0,9})$/.exec(id);
  const payee = m ? Number(m[2]) : 0;
  if (!m?.[1] || payee > 4_294_967_295) throw new ApiError("not_found", "no such payslip");
  return [m[1], payee];
}

function toPayslip(run: PayrollRun, payeeId: number): Payslip | null {
  const leg = run.legs.find((l) => l.payeeId === payeeId);
  const tx = leg ? run.transactions.find((t) => t.chunk === leg.chunk) : undefined;
  if (!leg || !tx || tx.status !== "succeeded") return null;
  return { runId: run.id, chainRunId: run.runId, referenceRate: run.referenceRate, referenceDate: run.referenceDate, leg, tx, createdAt: run.createdAt };
}
