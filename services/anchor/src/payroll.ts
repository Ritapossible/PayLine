// Payroll legs at the anchor. run_payroll moves every naira leg's USDC to the
// anchor and writes a receipt per payee in one transaction. The API tells the
// anchor which legs it should pay (run, payee, quote); the anchor pays a bank
// only after reading that leg's receipt on-chain and finding it matches the
// quote exactly. Registration alone never moves money.
import { Asset, Keypair, scValToNative, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { BankRailError, provedReference, type BankRail, type ReceiptRef, type TransferResult } from "@payline/bank-rail";
import { newId } from "@payline/shared";
import { RegistryError, ReceiptStatus, payrollSource, registryErrorCode, scv } from "@payline/stellar";
import { big, withTransaction, type Db, type Queryable } from "./db/index.js";
import { SimulationRefused } from "./chain.js";
import { MAX_REFUSED_ATTEMPTS, classifyStepError } from "./retry.js";
import { getQuote, type QuoteRow } from "./store.js";
import { sandboxAssumedPaid } from "./sandbox.js";
import { runParts } from "./worker.js";

export type PayrollLegStatus =
  | "awaiting_receipt"
  | "settled"
  | "paying_bank"
  | "paid"
  | "refunding"
  | "refunded"
  | "abandoned"
  | "needs_support";

/** The only moves a payroll leg may make. */
export const LEG_TRANSITIONS: Readonly<Record<PayrollLegStatus, readonly PayrollLegStatus[]>> = {
  awaiting_receipt: ["settled", "abandoned", "needs_support"],
  settled: ["paying_bank", "refunding", "needs_support"],
  paying_bank: ["paid", "refunding", "needs_support"],
  refunding: ["refunded", "needs_support"],
  paid: [],
  refunded: [],
  abandoned: [],
  // Only by an operator (support.ts): back to the step it stopped in, or on to refunding.
  needs_support: ["awaiting_receipt", "settled", "paying_bank", "refunding"],
};

export interface PayrollLegRow {
  readonly id: string;
  readonly runId: bigint;
  readonly chunk: number;
  readonly payeeId: number;
  readonly quoteId: string;
  readonly account: string;
  readonly status: PayrollLegStatus;
  readonly usdcWallet: string | null;
  readonly receiptLedger: number | null;
  readonly bankProvider: string | null;
  readonly bankTransferId: string | null;
  /** The reference the bank transfer was sent with; null for transfers sent with the leg id. */
  readonly transferRef: string | null;
  readonly bankStatus: string | null;
  readonly bankReference: string | null;
  readonly refundTx: string | null;
  readonly failure: string | null;
  readonly attempts: number;
  readonly supportFrom: PayrollLegStatus | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

type Row = Record<string, unknown>;
const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function toLeg(r: Row): PayrollLegRow {
  return {
    id: String(r["id"]),
    runId: big(r["run_id"]),
    chunk: Number(r["chunk"]),
    payeeId: Number(r["payee_id"]),
    quoteId: String(r["quote_id"]),
    account: String(r["account"]),
    status: String(r["status"]) as PayrollLegStatus,
    usdcWallet: optStr(r["usdc_wallet"]),
    receiptLedger: r["receipt_ledger"] === null || r["receipt_ledger"] === undefined ? null : Number(r["receipt_ledger"]),
    bankProvider: optStr(r["bank_provider"]),
    bankTransferId: optStr(r["bank_transfer_id"]),
    transferRef: optStr(r["transfer_ref"]),
    bankStatus: optStr(r["bank_status"]),
    bankReference: optStr(r["bank_reference"]),
    refundTx: optStr(r["refund_tx"]),
    failure: optStr(r["failure"]),
    attempts: Number(r["attempts"] ?? 0),
    supportFrom: (optStr(r["support_from"]) as PayrollLegStatus | null) ?? null,
    createdAt: r["created_at"] as Date,
    updatedAt: r["updated_at"] as Date,
  };
}

export class PayrollLegError extends Error {
  override readonly name = "PayrollLegError";
  constructor(
    readonly code: "quote_not_found" | "leg_conflict" | "quote_used" | "invalid_leg",
    message: string,
  ) {
    super(message);
  }
}

const U64_MAX = 2n ** 64n - 1n;

/**
 * Records the naira legs of one run_payroll chunk for `account`. Idempotent:
 * the same (run, payee, quote) again returns the existing leg. Each quote must
 * be a payroll quote of this account and can belong to one leg only.
 */
export function registerPayrollLegs(
  db: Db,
  input: { runId: bigint; chunk: number; account: string; legs: readonly { payeeId: number; quoteId: string }[] },
): Promise<PayrollLegRow[]> {
  if (input.runId < 0n || input.runId > U64_MAX) throw new PayrollLegError("invalid_leg", "run_id must be an unsigned 64-bit number");
  if (!Number.isInteger(input.chunk) || input.chunk < 0) throw new PayrollLegError("invalid_leg", "chunk must be a non-negative integer");
  const payees = new Set<number>();
  for (const leg of input.legs) {
    if (!Number.isInteger(leg.payeeId) || leg.payeeId <= 0 || leg.payeeId > 0xffff_ffff) throw new PayrollLegError("invalid_leg", "payee_id must be a u32 above 0");
    if (payees.has(leg.payeeId)) throw new PayrollLegError("invalid_leg", `payee ${leg.payeeId} appears twice`);
    payees.add(leg.payeeId);
  }
  return withTransaction(db, async (client) => {
    const out: PayrollLegRow[] = [];
    for (const leg of input.legs) {
      const quote = await getQuote(client, leg.quoteId);
      if (!quote || quote.kind !== "payroll" || quote.account !== input.account) {
        throw new PayrollLegError("quote_not_found", `payroll quote ${leg.quoteId} does not exist`);
      }
      const inserted = await client.query(
        `insert into payroll_legs (id, run_id, chunk, payee_id, quote_id, account)
         values ($1, $2, $3, $4, $5, $6) on conflict do nothing returning *`,
        [newId("pl"), input.runId.toString(), input.chunk, leg.payeeId, leg.quoteId, input.account],
      );
      if (inserted.rows[0]) {
        out.push(toLeg(inserted.rows[0] as Row));
        continue;
      }
      const existing = await legOf(client, input.account, input.runId, leg.payeeId);
      if (existing && existing.quoteId === leg.quoteId && existing.chunk === input.chunk) {
        out.push(existing);
        continue;
      }
      if (existing) throw new PayrollLegError("leg_conflict", `payee ${leg.payeeId} in run ${input.runId} is already registered with another quote`);
      throw new PayrollLegError("quote_used", `quote ${leg.quoteId} already belongs to another payroll leg`);
    }
    return out;
  });
}

/** A leg is the registering account's own: another account's (run, payee) neither blocks nor reveals it. */
async function legOf(q: Queryable, account: string, runId: bigint, payeeId: number): Promise<PayrollLegRow | null> {
  const { rows } = await q.query("select * from payroll_legs where account = $1 and run_id = $2 and payee_id = $3", [account, runId.toString(), payeeId]);
  return rows[0] ? toLeg(rows[0] as Row) : null;
}

export async function legsOfRun(q: Queryable, account: string, runId: bigint): Promise<PayrollLegRow[]> {
  const { rows } = await q.query("select * from payroll_legs where account = $1 and run_id = $2 order by chunk, payee_id", [account, runId.toString()]);
  return rows.map((r) => toLeg(r as Row));
}

export async function legsIn(q: Queryable, status: PayrollLegStatus, limit = 20): Promise<PayrollLegRow[]> {
  const { rows } = await q.query(
    "select * from payroll_legs where status = $1 and (next_attempt_at is null or next_attempt_at <= now()) order by updated_at limit $2",
    [status, limit],
  );
  return rows.map((r) => toLeg(r as Row));
}

/** Counts one failed try of a leg's current step and holds the next one back (5 s doubling, at most 10 minutes). */
export async function deferLeg(q: Queryable, id: string, error: string): Promise<number> {
  const { rows } = await q.query<{ attempts: number }>(
    `update payroll_legs set attempts = attempts + 1, last_error = $2,
       next_attempt_at = now() + make_interval(secs => least(5 * power(2, least(attempts, 10)), 600))
     where id = $1 returning attempts`,
    [id, error.slice(0, 2000)],
  );
  return rows[0]?.attempts ?? 0;
}

export interface LegChanges {
  usdcWallet?: string;
  receiptLedger?: number;
  bankProvider?: string;
  bankTransferId?: string | null;
  transferRef?: string;
  bankStatus?: string;
  bankReference?: string;
  refundTx?: string;
  failure?: string | null;
  supportFrom?: PayrollLegStatus | null;
}

const LEG_COLUMN: Record<keyof LegChanges, string> = {
  usdcWallet: "usdc_wallet",
  receiptLedger: "receipt_ledger",
  bankProvider: "bank_provider",
  bankTransferId: "bank_transfer_id",
  transferRef: "transfer_ref",
  bankStatus: "bank_status",
  bankReference: "bank_reference",
  refundTx: "refund_tx",
  failure: "failure",
  supportFrom: "support_from",
};

/** Compare-and-set, as for payouts: only succeeds while the leg is still in `from`. */
export async function transitionLeg(q: Queryable, id: string, from: PayrollLegStatus, to: PayrollLegStatus, changes: LegChanges = {}): Promise<PayrollLegRow> {
  if (!LEG_TRANSITIONS[from].includes(to)) throw new Error(`payroll leg ${id}: ${from} -> ${to} is not allowed`);
  const sets = ["status = $3", "updated_at = now()", "attempts = 0", "next_attempt_at = null", "last_error = null"];
  const values: unknown[] = [id, from, to];
  for (const [key, value] of Object.entries(changes) as [keyof LegChanges, unknown][]) {
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${LEG_COLUMN[key]} = $${values.length}`);
  }
  const { rows } = await q.query(`update payroll_legs set ${sets.join(", ")} where id = $1 and status = $2 returning *`, values);
  if (!rows[0]) throw new Error(`payroll leg ${id} is no longer ${from}`);
  return toLeg(rows[0] as Row);
}

async function setBankStatus(q: Queryable, id: string, status: PayrollLegStatus, bankStatus: string): Promise<void> {
  await q.query("update payroll_legs set bank_status = $3, updated_at = now() where id = $1 and status = $2", [id, status, bankStatus]);
}

/** A payroll receipt as the contract stores it, decoded. */
export interface PayrollReceipt {
  readonly usdcWallet: string | null;
  readonly bankRef: Buffer | null;
  readonly nairaLegUsdc: bigint;
  readonly ngnOut: bigint;
  readonly quoteId: string;
  readonly status: number;
  readonly ledger: number;
}

export function decodePayrollReceipt(value: xdr.ScVal): PayrollReceipt {
  const r = scValToNative(value) as Record<string, unknown>;
  const bankRefValue = r["bank_ref"];
  return {
    usdcWallet: typeof r["usdc_wallet"] === "string" ? r["usdc_wallet"] : null,
    bankRef: Buffer.isBuffer(bankRefValue) ? bankRefValue : bankRefValue instanceof Uint8Array ? Buffer.from(bankRefValue) : null,
    nairaLegUsdc: BigInt(r["naira_leg_usdc"] as bigint),
    ngnOut: BigInt(r["ngn_out"] as bigint),
    quoteId: String(r["quote_id"]),
    status: Number(r["status"]),
    ledger: Number(r["ledger"]),
  };
}

/** What a receipt must say before the anchor pays the bank. Returns the problems, empty when it matches. */
export function receiptProblems(receipt: PayrollReceipt, quote: QuoteRow, closedAt: Date, graceMs: number): string[] {
  const problems: string[] = [];
  if (receipt.quoteId !== quote.id) problems.push(`receipt names quote ${receipt.quoteId}`);
  if (receipt.nairaLegUsdc !== quote.payUsdc) problems.push(`receipt naira leg is ${receipt.nairaLegUsdc}, quote sold ${quote.payUsdc}`);
  if (receipt.ngnOut !== quote.amountKobo) problems.push(`receipt promises ${receipt.ngnOut} kobo, quote was for ${quote.amountKobo}`);
  if (!receipt.bankRef || !receipt.bankRef.equals(quote.bankRef)) problems.push("receipt bank_ref is not the quote's bank account");
  if (!receipt.usdcWallet) problems.push("receipt has no USDC wallet to refund to");
  // The API builds run_payroll to expire with its quotes, so a late receipt means someone else built the call.
  if (closedAt.getTime() > quote.expiresAt.getTime() + graceMs) problems.push(`receipt landed at ${closedAt.toISOString()}, after the quote expired`);
  return problems;
}

/** The chain operations the payroll settler needs. `Chain` provides them. */
export interface PayrollChain {
  once(subject: string, kind: string, prepare: () => Promise<Transaction>): Promise<string>;
  prepareContractCall(signer: Keypair, contractId: string, method: string, args: xdr.ScVal[]): Promise<Transaction>;
  /** A classic payment to a G account, a SAC transfer to a contract wallet (C...). */
  preparePayTo(signer: Keypair, to: string, asset: Asset, amountUnits: bigint): Promise<Transaction>;
  read(source: string, contractId: string, method: string, args: xdr.ScVal[]): Promise<xdr.ScVal | undefined>;
  ledgerCloseTime(sequence: number): Promise<Date>;
}

export interface PayrollSettlerOptions {
  readonly db: Db;
  readonly chain: PayrollChain;
  readonly rail: BankRail;
  readonly contractId: string;
  readonly settler: Keypair;
  readonly anchor: Keypair;
  readonly usdc: Asset;
  readonly senderName: string;
  /** How long after a quote expires a missing receipt means the run never landed. */
  readonly abandonAfterMs?: number;
  /** Slack allowed between a quote's expiry and the ledger that wrote its receipt. */
  readonly receiptGraceMs?: number;
  /** Sandbox only, off by default: see sandbox.ts. */
  readonly sandboxAssumePaidAfterMs?: number;
  readonly now?: () => Date;
  readonly log?: (message: string) => void;
}

const SENDING = "sending";
const UNKNOWN = "unknown";

export class PayrollSettler {
  readonly #o: PayrollSettlerOptions;

  constructor(options: PayrollSettlerOptions) {
    this.#o = options;
  }

  async tick(): Promise<void> {
    const each = (status: PayrollLegStatus, step: (leg: PayrollLegRow) => Promise<void>) => async () => {
      for (const leg of await legsIn(this.#o.db, status)) await this.#guard(leg, () => step(leg));
    };
    await runParts(
      "payroll",
      [
        ["awaiting_receipt", each("awaiting_receipt", (leg) => this.#checkReceipt(leg))],
        ["settled", each("settled", (leg) => this.#sendToBank(leg))],
        ["paying_bank", each("paying_bank", (leg) => this.#checkBank(leg))],
        ["refunding", each("refunding", (leg) => this.#refund(leg))],
      ],
      this.#o.log,
    );
  }

  /** As for payouts (settler.ts): passing trouble waits, refusals are counted, the rest stops for a person. */
  async #guard(leg: PayrollLegRow, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      let outcome = classifyStepError(error);
      if (outcome !== "stop") {
        const attempts = await deferLeg(this.#o.db, leg.id, message);
        if (outcome === "count" && attempts >= MAX_REFUSED_ATTEMPTS) outcome = "stop";
        else {
          this.#o.log?.(`payroll ${leg.id} (${leg.status}): will retry (try ${attempts}): ${message}`);
          return;
        }
      }
      this.#o.log?.(`payroll ${leg.id} (${leg.status}): needs support: ${message}`);
      await transitionLeg(this.#o.db, leg.id, leg.status, "needs_support", { failure: message, supportFrom: leg.status }).catch(() => undefined);
    }
  }

  async #quote(leg: PayrollLegRow): Promise<QuoteRow> {
    const quote = await getQuote(this.#o.db, leg.quoteId);
    if (!quote) throw new Error(`payroll leg ${leg.id} has no quote`);
    return quote;
  }

  #source(leg: PayrollLegRow): xdr.ScVal {
    return payrollSource(leg.runId, leg.payeeId);
  }

  async #receipt(leg: PayrollLegRow): Promise<PayrollReceipt | null> {
    try {
      const value = await this.#o.chain.read(this.#o.settler.publicKey(), this.#o.contractId, "receipt", [this.#source(leg)]);
      if (!value) throw new Error("receipt read returned nothing");
      return decodePayrollReceipt(value);
    } catch (error) {
      if (error instanceof SimulationRefused && registryErrorCode(error.message) === RegistryError.ReceiptNotFound) return null;
      throw error;
    }
  }

  /** awaiting_receipt -> settled once the receipt on-chain matches the quote. */
  async #checkReceipt(leg: PayrollLegRow): Promise<void> {
    const quote = await this.#quote(leg);
    const receipt = await this.#receipt(leg);
    const now = this.#o.now?.() ?? new Date();
    if (!receipt) {
      if (now.getTime() > quote.expiresAt.getTime() + (this.#o.abandonAfterMs ?? 15 * 60_000)) {
        await transitionLeg(this.#o.db, leg.id, "awaiting_receipt", "abandoned", { failure: "no receipt on-chain: the run never landed, so no money reached the anchor" });
        this.#o.log?.(`payroll ${leg.id}: abandoned, no receipt`);
      }
      return;
    }
    if (receipt.status !== ReceiptStatus.Settled) {
      throw new Error(`receipt is already ${receipt.status === ReceiptStatus.Paid ? "paid" : "refunded"}; check what happened before acting`);
    }
    const closedAt = await this.#o.chain.ledgerCloseTime(receipt.ledger);
    const problems = receiptProblems(receipt, quote, closedAt, this.#o.receiptGraceMs ?? 60_000);
    if (problems.length) throw new Error(`receipt does not match the quote: ${problems.join("; ")}`);
    await transitionLeg(this.#o.db, leg.id, "awaiting_receipt", "settled", { usdcWallet: receipt.usdcWallet ?? "", receiptLedger: receipt.ledger });
    this.#o.log?.(`payroll ${leg.id}: receipt matches quote ${quote.id}`);
  }

  /** settled -> paying_bank, status first so a crash mid-call never sends twice. */
  async #sendToBank(leg: PayrollLegRow): Promise<void> {
    const quote = await this.#quote(leg);
    // The reference comes from the on-chain receipt, so a bank proof can be checked against it.
    const proofSource: ReceiptRef = { kind: "payroll", runId: leg.runId, payeeId: leg.payeeId };
    const transferRef = provedReference(proofSource);
    const sending = await transitionLeg(this.#o.db, leg.id, "settled", "paying_bank", {
      bankProvider: this.#o.rail.provider,
      bankStatus: SENDING,
      transferRef,
    });
    let result: TransferResult;
    try {
      result = await this.#o.rail.sendTransfer({
        reference: transferRef,
        proofSource,
        amountKobo: quote.amountKobo,
        bankCode: quote.bankCode,
        accountNumber: quote.accountNumber,
        accountName: quote.accountName,
        narration: `Payline payroll ${leg.runId.toString()}`.slice(0, 100),
        senderName: this.#o.senderName,
      });
    } catch (error) {
      if (error instanceof BankRailError && error.transferRefused) {
        await transitionLeg(this.#o.db, leg.id, "paying_bank", "refunding", { bankStatus: error.code, failure: error.message });
        this.#o.log?.(`payroll ${leg.id}: bank refused (${error.code}); refunding the payee's wallet`);
        return;
      }
      // No answer, an unreadable one, or "duplicate reference": the transfer may exist. Look it up, never resend.
      await setBankStatus(this.#o.db, leg.id, "paying_bank", UNKNOWN);
      throw error;
    }
    await this.#o.db.query("update payroll_legs set bank_transfer_id = $2, bank_status = $3, bank_proof = $4, updated_at = now() where id = $1", [
      leg.id,
      result.providerId,
      result.providerStatus,
      result.proof === undefined ? null : JSON.stringify(result.proof),
    ]);
    await this.#onBankResult({ ...sending, bankTransferId: result.providerId, bankStatus: result.providerStatus }, result);
  }

  async #checkBank(leg: PayrollLegRow): Promise<void> {
    const unsure = leg.bankStatus === SENDING || leg.bankStatus === UNKNOWN;
    if (!this.#o.rail.canQueryStatus) {
      if (unsure) throw new Error("the transfer call got no answer and this bank rail cannot check status; do not resend");
      const assumed = sandboxAssumedPaid(leg, {
        provider: this.#o.rail.provider,
        reference: leg.id,
        amountKobo: (await this.#quote(leg)).amountKobo,
        afterMs: this.#o.sandboxAssumePaidAfterMs,
        now: this.#o.now?.() ?? new Date(),
        unsureStatuses: [SENDING, UNKNOWN],
      });
      if (assumed) {
        this.#o.log?.(`payroll ${leg.id}: SANDBOX ONLY: treating the accepted transfer ${leg.bankTransferId ?? ""} as paid`);
        await this.#onBankResult(leg, assumed);
      }
      return;
    }
    await this.#onBankResult(leg, await this.#o.rail.getTransfer(leg.transferRef ?? leg.id));
  }

  async #onBankResult(leg: PayrollLegRow, result: TransferResult): Promise<void> {
    if (result.amountKobo !== (await this.#quote(leg)).amountKobo) throw new Error(`provider reports ${result.amountKobo} kobo, quote was for a different amount`);
    switch (result.state) {
      case "pending":
        if (result.providerStatus !== leg.bankStatus) await setBankStatus(this.#o.db, leg.id, "paying_bank", result.providerStatus);
        return;
      case "succeeded": {
        const bankReference = result.providerId ?? leg.id;
        await this.#o.chain.once(leg.id, "mark_bank_paid", () =>
          this.#o.chain.prepareContractCall(this.#o.settler, this.#o.contractId, "mark_bank_paid", [this.#source(leg), scv.string(bankReference)]),
        );
        await transitionLeg(this.#o.db, leg.id, "paying_bank", "paid", { bankStatus: result.providerStatus, bankReference });
        this.#o.log?.(`payroll ${leg.id}: paid, bank reference ${bankReference}`);
        return;
      }
      case "failed":
      case "refunded":
        await transitionLeg(this.#o.db, leg.id, "paying_bank", "refunding", { bankStatus: result.providerStatus, failure: `bank transfer ${result.state}` });
        this.#o.log?.(`payroll ${leg.id}: bank transfer ${result.state}; refunding the payee's wallet`);
        return;
    }
  }

  /**
   * refunding -> refunded. The naira leg's USDC goes to the payee's own wallet
   * from the receipt, never back to the employer. The fee already went to
   * Payline inside run_payroll and is not part of the leg.
   */
  async #refund(leg: PayrollLegRow): Promise<void> {
    const quote = await this.#quote(leg);
    const to = leg.usdcWallet;
    if (!to) throw new Error("no USDC wallet on record for this payee");
    const refundTx = await this.#o.chain.once(leg.id, "refund", () => this.#o.chain.preparePayTo(this.#o.anchor, to, this.#o.usdc, quote.payUsdc));
    try {
      await this.#o.chain.once(leg.id, "mark_refunded", () =>
        this.#o.chain.prepareContractCall(this.#o.settler, this.#o.contractId, "mark_refunded", [this.#source(leg), scv.bytes(Buffer.from(refundTx, "hex"))]),
      );
    } catch (error) {
      // Marked by an earlier transaction whose bookkeeping we lost.
      if (!(error instanceof SimulationRefused && registryErrorCode(error.message) === RegistryError.ReceiptFinal)) throw error;
    }
    await transitionLeg(this.#o.db, leg.id, "refunding", "refunded", { refundTx });
    this.#o.log?.(`payroll ${leg.id}: refunded ${to} in ${refundTx}`);
  }
}
