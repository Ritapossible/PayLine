import { Asset, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { BankRailError, provedReference, type BankRail, type ReceiptRef, type TransferResult } from "@payline/bank-rail";
import { ORACLE_ERRORS, RegistryError, payoutRecord, payoutSource, registryErrorCode } from "@payline/stellar";
import { big, type Db } from "./db/index.js";
import { Chain, ChainBusy, ChainOpFailed, ChainRejected, SimulationRefused } from "./chain.js";
import { MAX_REFUSED_ATTEMPTS, classifyStepError } from "./retry.js";
import {
  deferPayout,
  getQuote,
  payoutsIn,
  toPayout,
  transition,
  updateBankStatus,
  type PayoutRow,
  type PayoutStatus,
  type QuoteRow,
} from "./store.js";
import { sandboxAssumedPaid } from "./sandbox.js";
import { runParts } from "./worker.js";
import { holderOf, payoutSecret } from "@payline/zk";

export interface SettlerOptions {
  readonly db: Db;
  readonly chain: Chain;
  readonly rail: BankRail;
  readonly contractId: string;
  /** Signs record_payout, mark_bank_paid and mark_refunded. */
  readonly settler: Keypair;
  /** Holds deposits; sends refunds and forwards fees. */
  readonly anchor: Keypair;
  readonly feesAccount: string;
  readonly usdc: Asset;
  readonly senderName: string;
  /** A payout still awaiting funds this long after its deadline expires. */
  readonly expiryGraceMs?: number;
  /** Sandbox only, off by default: see sandbox.ts. */
  readonly sandboxAssumePaidAfterMs?: number;
  /** PROOF_SECRET: when set, each paid receipt is committed to the private-receipt tree. */
  readonly proofSecret?: string;
  readonly log?: (message: string) => void;
}

/**
 * commit_receipt's arguments for a paid payout: its source and the holder,
 * Poseidon(secret, "payline-holder"), where the secret is derived from
 * PROOF_SECRET and never stored. The API derives the same secret to prove.
 */
export function commitReceiptArgs(proofSecret: string, payoutId: bigint): xdr.ScVal[] {
  return [payoutSource(payoutId), nativeToScVal(holderOf(payoutSecret(proofSecret, payoutId)), { type: "u256" })];
}

/** Bank statuses we set ourselves while a transfer call is in flight. */
const SENDING = "sending";
const UNKNOWN = "unknown";

export class Settler {
  readonly #o: SettlerOptions;

  constructor(options: SettlerOptions) {
    this.#o = options;
  }

  /** One pass over everything that can move. Safe to run repeatedly; each step is idempotent. */
  async tick(): Promise<void> {
    const each = (status: PayoutStatus, step: (payout: PayoutRow) => Promise<void>) => async () => {
      for (const p of await payoutsIn(this.#o.db, status)) await this.#guard(p, () => step(p));
    };
    // Each part runs even if another fails: a stuck refund queue must not stop bank payouts.
    await runParts(
      "settler",
      [
        ["expire", () => this.#expire()],
        ["stray refunds", () => this.#refundStrayDeposits()],
        ["funded", each("funded", (p) => this.#record(p))],
        ["settled", each("settled", (p) => this.#sendToBank(p))],
        ["paying_bank", each("paying_bank", (p) => this.#checkBank(p))],
        ["refunding", each("refunding", (p) => this.#refund(p))],
        ["private receipts", () => this.#commitEarlierReceipts()],
      ],
      this.#o.log,
    );
  }

  /**
   * Passing trouble waits and is tried again with a growing delay; a refused
   * transaction is counted; anything else stops the payout for a person, who
   * can send it back where it stopped (support.ts) once the cause is fixed.
   */
  async #guard(payout: PayoutRow, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      let outcome = classifyStepError(error);
      if (outcome !== "stop") {
        const attempts = await deferPayout(this.#o.db, payout.id, message);
        if (outcome === "count" && attempts >= MAX_REFUSED_ATTEMPTS) outcome = "stop";
        else {
          this.#o.log?.(`${payout.id} (${payout.status}): will retry (try ${attempts}): ${message}`);
          return;
        }
      }
      if (await this.#refundUnrecorded(payout, error, message)) return;
      this.#o.log?.(`${payout.id} (${payout.status}): needs support: ${message}`);
      await transition(this.#o.db, payout.id, payout.status, "needs_support", { failure: message, supportFrom: payout.status }).catch(() => undefined);
    }
  }

  /**
   * A funded payout whose receipt the network will not take (the contract refused it,
   * it landed and failed, or it was refused too many times) gets its USDC back
   * without waiting for a person: no receipt means no naira was or will be sent.
   * Only when the chain itself confirms there is no receipt; otherwise a person looks.
   */
  async #refundUnrecorded(payout: PayoutRow, error: unknown, message: string): Promise<boolean> {
    if (payout.status !== "funded") return false;
    if (!(error instanceof SimulationRefused || error instanceof ChainOpFailed || error instanceof ChainRejected)) return false;
    try {
      if (await this.#hasReceipt(payout)) return false;
    } catch {
      return false;
    }
    await transition(this.#o.db, payout.id, "funded", "refunding", { failure: `the receipt could not be written, so the deposit is refunded: ${message}` });
    this.#o.log?.(`${payout.id}: receipt could not be written; refunding (${message})`);
    return true;
  }

  async #quote(payout: PayoutRow): Promise<QuoteRow> {
    const quote = await getQuote(this.#o.db, payout.quoteId);
    if (!quote) throw new Error(`payout ${payout.id} has no quote`);
    return quote;
  }

  async #expire(): Promise<void> {
    const grace = this.#o.expiryGraceMs ?? 5 * 60_000;
    const { rowCount } = await this.#o.db.query(
      `update payouts set status = 'expired', updated_at = now()
       where status = 'awaiting_funds' and funds_deadline < now() - make_interval(secs => $1)`,
      [grace / 1000],
    );
    if (rowCount) this.#o.log?.(`expired ${rowCount} payout(s) that were never funded`);
  }

  /**
   * Wrong amount, late, or unknown deposit address: the USDC goes back to
   * whoever sent it, by SAC transfer when that is a contract wallet. The
   * least recently tried go first, so a refund that keeps failing cannot hold
   * up the others. A refund that landed and failed (an account without a
   * USDC trustline, say), or that the network refused MAX_REFUSED_ATTEMPTS
   * times, stops at refund_failed for a person.
   */
  async #refundStrayDeposits(): Promise<void> {
    const { rows } = await this.#o.db.query<{ operation_id: string; from_account: string; amount_usdc: string }>(
      `select operation_id, from_account, amount_usdc from deposits where disposition = 'refund_due'
       order by last_refund_attempt_at nulls first, created_at limit 20`,
    );
    for (const d of rows) {
      try {
        const hash = await this.#o.chain.once(`deposit:${d.operation_id}`, "refund", () =>
          this.#o.chain.preparePayTo(this.#o.anchor, d.from_account, this.#o.usdc, big(d.amount_usdc)),
        );
        await this.#o.db.query("update deposits set disposition = 'refunded', refund_tx = $2, refund_error = null where operation_id = $1", [d.operation_id, hash]);
        this.#o.log?.(`returned stray deposit ${d.operation_id} to ${d.from_account}: ${hash}`);
      } catch (error) {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        const outcome = error instanceof ChainOpFailed ? "stop" : classifyStepError(error);
        const { rows: after } = await this.#o.db.query<{ disposition: string; refund_attempts: number }>(
          `update deposits set last_refund_attempt_at = now(), refund_error = $2,
             refund_attempts = refund_attempts + case when $3::text = 'retry' then 0 else 1 end,
             disposition = case when $3::text = 'stop' or ($3::text = 'count' and refund_attempts + 1 >= $4::int) then 'refund_failed' else disposition end
           where operation_id = $1 and disposition = 'refund_due' returning disposition, refund_attempts`,
          [d.operation_id, message.slice(0, 2000), outcome, MAX_REFUSED_ATTEMPTS],
        );
        const failed = after[0]?.disposition === "refund_failed";
        this.#o.log?.(`stray deposit ${d.operation_id}: ${failed ? "REFUND FAILED, needs support" : "will retry"}: ${message}`);
      }
    }
  }

  /** funded -> settled: the receipt goes on-chain before any bank call. */
  async #record(payout: PayoutRow): Promise<void> {
    const quote = await this.#quote(payout);
    if (!payout.depositTx) throw new Error("funded payout has no deposit transaction");
    const args = [
      payoutRecord({
        payoutId: payout.muxId,
        bankRef: quote.bankRef,
        usdcPaid: quote.payUsdc,
        ngnOut: quote.amountKobo,
        referenceRate: quote.referenceRate,
        referenceDate: Number(quote.referenceDate.replaceAll("-", "")),
        feeUsdc: quote.feeUsdc,
        quoteId: quote.id,
        depositTx: Buffer.from(payout.depositTx, "hex"),
      }),
    ];
    let recordTx: string;
    try {
      recordTx = await this.#o.chain.once(payout.id, "record_payout", () =>
        this.#o.chain.prepareContractCall(this.#o.settler, this.#o.contractId, "record_payout", args),
      );
    } catch (error) {
      // Recorded by an earlier transaction whose bookkeeping we lost: the receipt is what matters.
      const code = error instanceof SimulationRefused ? registryErrorCode(error.message) : null;
      if (code === RegistryError.PayoutExists) {
        recordTx = "recorded-earlier";
      } else if (code !== null && ORACLE_ERRORS.includes(code)) {
        // The contract's rate guard refused the rate (docs/ORACLE.md). No receipt was written and no
        // naira was sent, so the payer gets every unit back rather than waiting on a person.
        await transition(this.#o.db, payout.id, "funded", "refunding", { failure: `rate guard refused the receipt (contract error #${code})` });
        this.#o.log?.(`${payout.id}: rate guard refused the receipt (#${code}); refunding`);
        return;
      } else {
        throw error;
      }
    }
    await transition(this.#o.db, payout.id, "funded", "settled", { recordTx });
    this.#o.log?.(`${payout.id}: receipt on-chain (${recordTx})`);
  }

  /**
   * settled -> paying_bank. The status changes before the transfer call, so a
   * crash mid-call can never lead to a second transfer: on restart the payout
   * is found in paying_bank with no answer and goes to a status check.
   */
  async #sendToBank(payout: PayoutRow): Promise<void> {
    const quote = await this.#quote(payout);
    // The reference comes from the on-chain receipt, so a bank proof can be checked against it.
    const proofSource: ReceiptRef = { kind: "payout", payoutId: payout.muxId };
    const transferRef = provedReference(proofSource);
    const sending = await transition(this.#o.db, payout.id, "settled", "paying_bank", {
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
        narration: `Payline ${payout.reference}`.slice(0, 100),
        senderName: this.#o.senderName,
      });
    } catch (error) {
      if (error instanceof BankRailError && error.transferRefused) {
        // The provider refused outright; no naira moved. Return the USDC.
        await transition(this.#o.db, payout.id, "paying_bank", "refunding", { bankStatus: error.code, failure: error.message });
        this.#o.log?.(`${payout.id}: bank refused (${error.code}); refunding`);
        return;
      }
      // No answer, an unreadable one, or "duplicate reference": the transfer may exist. Look it up, never resend.
      await updateBankStatus(this.#o.db, payout.id, "paying_bank", UNKNOWN);
      throw error;
    }
    await this.#o.db.query("update payouts set bank_transfer_id = $2, bank_status = $3, bank_proof = $4, updated_at = now() where id = $1", [
      payout.id,
      result.providerId,
      result.providerStatus,
      result.proof === undefined ? null : JSON.stringify(result.proof),
    ]);
    this.#o.log?.(
      `${payout.id}: sent to ${result.provider}, ${result.providerStatus} (${result.providerId ?? "no id yet"})${result.proof ? ", with a zkTLS proof" : ""}`,
    );
    await this.#onBankResult({ ...sending, bankTransferId: result.providerId, bankStatus: result.providerStatus }, result);
  }

  /** paying_bank: only the provider can say paid, failed or refunded. */
  async #checkBank(payout: PayoutRow): Promise<void> {
    const unsure = payout.bankStatus === SENDING || payout.bankStatus === UNKNOWN;
    if (!this.#o.rail.canQueryStatus) {
      if (unsure) {
        throw new Error("the transfer call got no answer and this bank rail cannot check status; do not resend");
      }
      const assumed = sandboxAssumedPaid(payout, {
        provider: this.#o.rail.provider,
        reference: payout.id,
        amountKobo: (await this.#quote(payout)).amountKobo,
        afterMs: this.#o.sandboxAssumePaidAfterMs,
        now: new Date(),
        unsureStatuses: [SENDING, UNKNOWN],
      });
      if (assumed) {
        this.#o.log?.(`${payout.id}: SANDBOX ONLY: treating the accepted transfer ${payout.bankTransferId ?? ""} as paid`);
        await this.#onBankResult(payout, assumed);
      }
      return; // pending; with no status check available it stays pending
    }
    const result = await this.#o.rail.getTransfer(payout.transferRef ?? payout.id);
    await this.#onBankResult(payout, result);
  }

  async #onBankResult(payout: PayoutRow, result: TransferResult): Promise<void> {
    if (result.amountKobo !== (await this.#quote(payout)).amountKobo) {
      throw new Error(`provider reports ${result.amountKobo} kobo, quote was for a different amount`);
    }
    switch (result.state) {
      case "pending":
        if (result.providerStatus !== payout.bankStatus) await updateBankStatus(this.#o.db, payout.id, "paying_bank", result.providerStatus);
        return;
      case "succeeded":
        await this.#markPaid(payout, result);
        return;
      case "failed":
      case "refunded":
        await transition(this.#o.db, payout.id, "paying_bank", "refunding", {
          bankStatus: result.providerStatus,
          failure: `bank transfer ${result.state}`,
        });
        this.#o.log?.(`${payout.id}: bank transfer ${result.state}; refunding`);
        return;
    }
  }

  /** paying_bank -> paid: the bank reference goes on the receipt, then the fee is earned. */
  async #markPaid(payout: PayoutRow, result: TransferResult): Promise<void> {
    const quote = await this.#quote(payout);
    const bankReference = result.providerId ?? payout.id;
    await this.#o.chain.once(payout.id, "mark_bank_paid", () =>
      this.#o.chain.prepareContractCall(this.#o.settler, this.#o.contractId, "mark_bank_paid", [
        payoutSource(payout.muxId),
        xdr.ScVal.scvString(bankReference),
      ]),
    );
    if (this.#o.proofSecret) await this.#commitReceipt(payout, this.#o.proofSecret);
    const feeTx =
      quote.feeUsdc > 0n
        ? await this.#o.chain.once(payout.id, "fee", () =>
            this.#o.chain.preparePayTo(this.#o.anchor, this.#o.feesAccount, this.#o.usdc, quote.feeUsdc),
          )
        : undefined;
    await transition(this.#o.db, payout.id, "paying_bank", "paid", {
      bankStatus: result.providerStatus,
      bankReference,
      ...(feeTx === undefined ? {} : { feeTx }),
    });
    this.#o.log?.(`${payout.id}: paid, bank reference ${bankReference}`);
  }

  /**
   * Adds the paid receipt to the private-receipt tree. Best effort: the payout
   * is paid either way, so a refusal is logged and never stops it. A busy
   * chain retries on the next tick like any other step.
   */
  async #commitReceipt(payout: PayoutRow, proofSecret: string): Promise<boolean> {
    try {
      await this.#o.chain.once(payout.id, "commit_receipt", () =>
        this.#o.chain.prepareContractCall(this.#o.settler, this.#o.contractId, "commit_receipt", commitReceiptArgs(proofSecret, payout.muxId)),
      );
      return true;
    } catch (error) {
      if (error instanceof ChainBusy) throw error;
      if (error instanceof SimulationRefused && registryErrorCode(error.message) === RegistryError.AlreadyCommitted) return false;
      this.#o.log?.(`${payout.id}: private-receipt commit skipped: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Paid payouts the tree turned down for good (already committed, or refused); asked again only after a restart. */
  readonly #notCommittable = new Set<string>();

  /**
   * Adds receipts paid before PROOF_SECRET was set (or whose commit was
   * skipped) to the private-receipt tree, a few per pass, newest first.
   */
  async #commitEarlierReceipts(): Promise<void> {
    const secret = this.#o.proofSecret;
    if (!secret) return;
    const { rows } = await this.#o.db.query(
      `select p.* from payouts p
        where p.status = 'paid'
          and not exists (select 1 from chain_ops o where o.subject = p.id and o.kind = 'commit_receipt' and o.status in ('prepared', 'succeeded', 'failed'))
          and not (p.id = any($1::text[]))
        order by p.updated_at desc limit 5`,
      [[...this.#notCommittable]],
    );
    for (const payout of rows.map((r) => toPayout(r as Parameters<typeof toPayout>[0]))) {
      const committed = await this.#commitReceipt(payout, secret);
      if (!committed) this.#notCommittable.add(payout.id);
    }
  }

  /** refunding -> refunded: the full amount, fee included, goes back; the receipt says so. */
  async #refund(payout: PayoutRow): Promise<void> {
    const quote = await this.#quote(payout);
    const to = payout.refundTo ?? payout.depositFrom;
    if (!to) throw new Error("no refund address and no depositor on record");
    const refundTx = await this.#o.chain.once(payout.id, "refund", () =>
      this.#o.chain.preparePayTo(this.#o.anchor, to, this.#o.usdc, quote.totalUsdc),
    );
    if (await this.#hasReceipt(payout)) {
      await this.#o.chain.once(payout.id, "mark_refunded", () =>
        this.#o.chain.prepareContractCall(this.#o.settler, this.#o.contractId, "mark_refunded", [
          payoutSource(payout.muxId),
          xdr.ScVal.scvBytes(Buffer.from(refundTx, "hex")),
        ]),
      );
    }
    await transition(this.#o.db, payout.id, "refunding", "refunded", { refundTx });
    this.#o.log?.(`${payout.id}: refunded ${to} in ${refundTx}`);
  }

  async #hasReceipt(payout: PayoutRow): Promise<boolean> {
    try {
      await this.#o.chain.read(this.#o.settler.publicKey(), this.#o.contractId, "receipt", [payoutSource(payout.muxId)]);
      return true;
    } catch (error) {
      if (error instanceof SimulationRefused && registryErrorCode(error.message) === RegistryError.ReceiptNotFound) return false;
      throw error;
    }
  }
}
