// Reads a payout's receipt straight from the payline_registry contract, so a
// receipt can show its on-chain proof next to our own record. A read is a
// simulation: nothing is signed or submitted, and no account is needed.
import { Account, BASE_FEE, Contract, MuxedAccount, Networks, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { payoutSource, payrollSource, RegistryError, registryErrorCode } from "@payline/stellar";
import { TREE_DEPTH, type MerklePath } from "@payline/zk";
import type { ReceiptTreeReader } from "./private-receipts.js";

/** The all-zero account the Stellar SDK uses for read-only simulations. It never signs. */
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export type ChainReceiptStatus = "settled" | "paid" | "refunded";

/** A receipt as the contract stores it. Amounts and rates are 7-decimal units, `ngnOut` is kobo. */
export interface ChainReceipt {
  readonly grossUsdc: bigint;
  readonly usdcLeg: bigint;
  readonly nairaLegUsdc: bigint;
  readonly ngnOut: bigint;
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  /** CBN publication date as YYYYMMDD. */
  readonly referenceDate: number;
  readonly gapBps: number;
  /** The price oracles' naira per USDC when the receipt was written; null without a naira leg or before the rate guard. */
  readonly oracleRate: bigint | null;
  readonly feeUsdc: bigint;
  readonly quoteId: string;
  /** HMAC of the bank account (64 hex characters), or null for a receipt with no bank leg. */
  readonly bankRef: string | null;
  readonly status: ChainReceiptStatus;
  readonly bankReference: string | null;
  readonly refundTx: string | null;
  readonly ledger: number;
}

export interface ReceiptReader {
  /** The receipt for a single payout by its on-chain id, or null if the settler has not written one. */
  payoutReceipt(payoutId: bigint): Promise<ChainReceipt | null>;
  /** The receipt for one payee's leg of a payroll run, or null if that leg never landed. */
  payrollReceipt(runId: bigint, payeeId: number): Promise<ChainReceipt | null>;
}

const STATUSES: readonly ChainReceiptStatus[] = ["settled", "paid", "refunded"];

const big = (v: unknown, field: string): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  throw new Error(`receipt field ${field} is not an integer`);
};
const int = (v: unknown, field: string): number => {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "bigint" && v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(v);
  throw new Error(`receipt field ${field} is not a small integer`);
};
const text = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
  throw new Error("receipt text field has an unexpected type");
};
const hex = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  throw new Error("receipt hash field has an unexpected type");
};

/** Turns the contract's `Receipt` (as scValToNative decodes it) into a typed record. */
export function decodeReceipt(native: unknown): ChainReceipt {
  if (typeof native !== "object" || native === null) throw new Error("receipt is not a struct");
  const r = native as Record<string, unknown>;
  const statusIndex = int(r["status"], "status");
  const status = STATUSES[statusIndex];
  if (!status) throw new Error(`unknown receipt status ${statusIndex}`);
  return {
    grossUsdc: big(r["gross_usdc"], "gross_usdc"),
    usdcLeg: big(r["usdc_leg"], "usdc_leg"),
    nairaLegUsdc: big(r["naira_leg_usdc"], "naira_leg_usdc"),
    ngnOut: big(r["ngn_out"], "ngn_out"),
    executedRate: big(r["executed_rate"], "executed_rate"),
    referenceRate: big(r["reference_rate"], "reference_rate"),
    referenceDate: int(r["reference_date"], "reference_date"),
    gapBps: int(r["gap_bps"], "gap_bps"),
    oracleRate: r["oracle_rate"] === undefined || big(r["oracle_rate"], "oracle_rate") === 0n ? null : big(r["oracle_rate"], "oracle_rate"),
    feeUsdc: big(r["fee_usdc"], "fee_usdc"),
    quoteId: text(r["quote_id"]) ?? "",
    bankRef: hex(r["bank_ref"]),
    status,
    bankReference: text(r["bank_reference"]),
    refundTx: hex(r["refund_tx"]),
    ledger: int(r["ledger"], "ledger"),
  };
}

/** Turns `receipt_path`'s (leaf, siblings, root) into a MerklePath. */
export function decodePath(index: number, native: unknown): MerklePath {
  if (!Array.isArray(native) || native.length !== 3) throw new Error("receipt path is not a (leaf, siblings, root) tuple");
  const [leaf, siblings, root] = native as unknown[];
  if (!Array.isArray(siblings) || siblings.length !== TREE_DEPTH) throw new Error(`receipt path must have ${TREE_DEPTH} siblings`);
  return { index, leaf: big(leaf, "leaf"), siblings: siblings.map((s) => big(s, "sibling")), root: big(root, "root") };
}

/** The on-chain payout id: the muxed id of the payout's deposit address (M...). */
export function payoutIdOf(depositAddress: string): bigint | null {
  try {
    return BigInt(MuxedAccount.fromAddress(depositAddress, "0").id());
  } catch {
    return null;
  }
}

/** The registry's `reserves()`: the anchor's USDC against what it owes on unconfirmed naira legs. */
export interface ChainReserves {
  readonly anchor: string;
  readonly heldUsdc: bigint;
  readonly owedUsdc: bigint;
  readonly owedKobo: bigint;
  readonly openReceipts: number;
  readonly covered: boolean;
}

/** The registry's `oracle_rate()`, or the contract's reason it has none. */
export type ChainOracleRate =
  | { readonly ok: true; readonly rate: bigint; readonly ngnTimestamp: number; readonly usdcTimestamp: number }
  | { readonly ok: false; readonly reason: "stale" | "unavailable" };

export function decodeReserves(native: unknown): ChainReserves {
  if (typeof native !== "object" || native === null) throw new Error("reserves is not a struct");
  const r = native as Record<string, unknown>;
  if (typeof r["anchor"] !== "string" || typeof r["covered"] !== "boolean") throw new Error("reserves has unexpected fields");
  return {
    anchor: r["anchor"],
    heldUsdc: big(r["held_usdc"], "held_usdc"),
    owedUsdc: big(r["owed_usdc"], "owed_usdc"),
    owedKobo: big(r["owed_kobo"], "owed_kobo"),
    openReceipts: int(r["open_receipts"], "open_receipts"),
    covered: r["covered"],
  };
}

export class ChainUnavailable extends Error {
  override readonly name = "ChainUnavailable";
}

/** The network's fee for a transaction is more than one Stellar transaction may carry (a uint32 of stroops). */
export class NetworkFeeTooHigh extends Error {
  override readonly name = "NetworkFeeTooHigh";
  constructor(readonly feeStroops: bigint) {
    super(`the network fee for this transaction is ${feeStroops} stroops, above the ${MAX_TX_FEE} a Stellar transaction may carry`);
  }
}

/** The largest fee one Stellar transaction can carry, in stroops. */
export const MAX_TX_FEE = 4_294_967_295n;

/** Reads receipts over Soroban RPC by simulating `receipt(Payout(id))` or `receipt(Payroll(run, payee))`. */
export class RpcReceiptReader implements ReceiptReader, ReceiptTreeReader {
  readonly #server: rpc.Server;
  readonly #contractId: string;
  readonly #timeoutMs: number;

  constructor(o: { rpcUrl: string; contractId: string; timeoutMs?: number }) {
    this.#server = new rpc.Server(o.rpcUrl);
    this.#contractId = o.contractId;
    this.#timeoutMs = o.timeoutMs ?? 8_000;
  }

  async payoutReceipt(payoutId: bigint): Promise<ChainReceipt | null> {
    const value = await this.#simulate("receipt", payoutSource(payoutId));
    return value === "not_found" ? null : decodeReceipt(scValToNative(value));
  }

  async payrollReceipt(runId: bigint, payeeId: number): Promise<ChainReceipt | null> {
    const value = await this.#simulate("receipt", payrollSource(runId, payeeId));
    return value === "not_found" ? null : decodeReceipt(scValToNative(value));
  }

  async payoutCommitment(payoutId: bigint): Promise<number | null> {
    const value = await this.#simulate("receipt_commitment", payoutSource(payoutId));
    if (value === "not_found") return null;
    const native: unknown = scValToNative(value);
    return native === null || native === undefined ? null : int(native, "commitment");
  }

  async reserves(): Promise<ChainReserves> {
    const value = await this.#simulate("reserves");
    if (value === "not_found") throw new ChainUnavailable("reserves returned nothing");
    return decodeReserves(scValToNative(value));
  }

  async oracleRate(): Promise<ChainOracleRate> {
    let value: xdr.ScVal | "not_found";
    try {
      value = await this.#simulate("oracle_rate");
    } catch (error) {
      const code = error instanceof OracleRefused ? error.code : null;
      if (code === RegistryError.OracleStale) return { ok: false, reason: "stale" };
      if (code === RegistryError.OracleUnavailable) return { ok: false, reason: "unavailable" };
      throw error;
    }
    if (value === "not_found") throw new ChainUnavailable("oracle_rate returned nothing");
    const r = scValToNative(value) as Record<string, unknown>;
    return {
      ok: true,
      rate: big(r["rate"], "rate"),
      ngnTimestamp: Number(big(r["ngn_timestamp"], "ngn_timestamp")),
      usdcTimestamp: Number(big(r["usdc_timestamp"], "usdc_timestamp")),
    };
  }

  async path(index: number): Promise<MerklePath> {
    const value = await this.#simulate("receipt_path", xdr.ScVal.scvU32(index));
    if (value === "not_found") throw new ChainUnavailable(`no leaf at index ${index}`);
    return decodePath(index, scValToNative(value));
  }

  async #simulate(method: string, ...args: xdr.ScVal[]): Promise<xdr.ScVal | "not_found"> {
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(this.#contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    let simulation: rpc.Api.SimulateTransactionResponse;
    try {
      simulation = await withTimeout(this.#server.simulateTransaction(tx), this.#timeoutMs);
    } catch (error) {
      throw new ChainUnavailable(`Stellar RPC did not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (rpc.Api.isSimulationError(simulation)) {
      const code = registryErrorCode(simulation.error);
      if (code === RegistryError.ReceiptNotFound) return "not_found";
      if (code === RegistryError.OracleStale || code === RegistryError.OracleUnavailable) throw new OracleRefused(code);
      throw new ChainUnavailable(`receipt read failed: ${simulation.error.slice(0, 200)}`);
    }
    const value = simulation.result?.retval;
    if (!value) throw new ChainUnavailable("receipt read returned nothing");
    return value;
  }
}

/** The contract has no usable oracle price right now. */
class OracleRefused extends Error {
  override readonly name = "OracleRefused";
  constructor(readonly code: number) {
    super(`the contract has no usable oracle price (error #${code})`);
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} seconds`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Caches reads. A paid or refunded receipt never changes (the contract sets
 * the outcome once), so it is kept for a long time; anything else for a short
 * while. A missing receipt is cached briefly too, so a burst of reads does not
 * hammer the RPC while the settler is still writing it.
 */
export class CachedReceiptReader implements ReceiptReader {
  readonly #inner: ReceiptReader;
  readonly #now: () => number;
  readonly #cache = new Map<string, { value: ChainReceipt | null; until: number }>();
  static readonly MAX_ENTRIES = 5_000;
  static readonly FINAL_MS = 6 * 60 * 60_000;
  static readonly OPEN_MS = 15_000;

  constructor(inner: ReceiptReader, now: () => number = Date.now) {
    this.#inner = inner;
    this.#now = now;
  }

  payoutReceipt(payoutId: bigint): Promise<ChainReceipt | null> {
    return this.#cached(`payout:${payoutId}`, () => this.#inner.payoutReceipt(payoutId));
  }

  payrollReceipt(runId: bigint, payeeId: number): Promise<ChainReceipt | null> {
    return this.#cached(`payroll:${runId}:${payeeId}`, () => this.#inner.payrollReceipt(runId, payeeId));
  }

  async #cached(key: string, read: () => Promise<ChainReceipt | null>): Promise<ChainReceipt | null> {
    const now = this.#now();
    const hit = this.#cache.get(key);
    if (hit && hit.until > now) return hit.value;
    const value = await read();
    const final = value !== null && value.status !== "settled";
    if (this.#cache.size >= CachedReceiptReader.MAX_ENTRIES) {
      const oldest = this.#cache.keys().next();
      if (!oldest.done) this.#cache.delete(oldest.value);
    }
    this.#cache.delete(key);
    this.#cache.set(key, { value, until: now + (final ? CachedReceiptReader.FINAL_MS : CachedReceiptReader.OPEN_MS) });
    return value;
  }
}
