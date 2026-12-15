import { Horizon } from "@stellar/stellar-sdk";
import { parseUsdc } from "@payline/shared";
import { withTransaction, type Db } from "./db/index.js";
import { getCursor, setCursor, toPayout, type PayoutRow } from "./store.js";

/** One incoming payment to the anchor, already reduced to what matching needs. */
export interface IncomingPayment {
  readonly operationId: string;
  readonly pagingToken: string;
  readonly txHash: string;
  readonly from: string;
  /** The muxed id the payer sent to, or null for the plain G address. */
  readonly muxId: bigint | null;
  readonly amountUsdc: bigint;
  readonly receivedAt: Date;
}

export type Decision =
  | { readonly kind: "match"; readonly payoutId: string }
  | { readonly kind: "refund"; readonly payoutId: string | null; readonly reason: string };

/**
 * Decides what to do with a USDC payment to a deposit address. Only an exact
 * amount, in time, to a payout still waiting for funds is accepted. Anything
 * else goes back to the sender; nothing is kept and nothing is paid out.
 */
export function decide(payment: IncomingPayment, payout: PayoutRow | null, totalUsdc: bigint | null): Decision {
  if (payout === null || totalUsdc === null) return { kind: "refund", payoutId: null, reason: "no payout for this deposit address" };
  if (payout.status !== "awaiting_funds") return { kind: "refund", payoutId: payout.id, reason: `payout is ${payout.status}` };
  if (payment.receivedAt.getTime() > payout.fundsDeadline.getTime()) {
    return { kind: "refund", payoutId: payout.id, reason: "arrived after the funds deadline" };
  }
  if (payment.amountUsdc !== totalUsdc) {
    return { kind: "refund", payoutId: payout.id, reason: `expected exactly ${totalUsdc} units, got ${payment.amountUsdc}` };
  }
  return { kind: "match", payoutId: payout.id };
}

/**
 * Records one payment and its decision atomically, with the cursor. Replaying
 * the same operation is a no-op (the operation id is the primary key).
 */
export async function applyPayment(db: Db, cursorName: string, payment: IncomingPayment): Promise<Decision | null> {
  return withTransaction(db, async (tx) => {
    let decision: Decision | null = null;
    if (payment.muxId !== null) {
      const { rows } = await tx.query(
        `select p.*, q.total_usdc from payouts p join quotes q on q.id = p.quote_id where p.mux_id = $1 for update of p`,
        [payment.muxId.toString()],
      );
      const row = rows[0] as Record<string, unknown> | undefined;
      const payout = row ? toPayout(row) : null;
      decision = decide(payment, payout, row ? BigInt(String(row["total_usdc"])) : null);

      const inserted = await tx.query(
        `insert into deposits (operation_id, tx_hash, paging_token, from_account, mux_id, amount_usdc,
           payout_id, disposition, reason, received_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (operation_id) do nothing`,
        [
          payment.operationId,
          payment.txHash,
          payment.pagingToken,
          payment.from,
          payment.muxId.toString(),
          payment.amountUsdc.toString(),
          decision.payoutId,
          decision.kind === "match" ? "matched" : "refund_due",
          decision.kind === "refund" ? decision.reason : null,
          payment.receivedAt,
        ],
      );
      if (inserted.rowCount === 0) {
        decision = null; // already processed
      } else if (decision.kind === "match") {
        await tx.query(
          `update payouts set status = 'funded', deposit_tx = $2, deposit_from = $3, updated_at = now()
           where id = $1 and status = 'awaiting_funds'`,
          [decision.payoutId, payment.txHash, payment.from],
        );
      }
    }
    await setCursor(tx, cursorName, payment.pagingToken);
    return decision;
  });
}

type PaymentRecord = Horizon.ServerApi.PaymentOperationRecord | Horizon.ServerApi.PathPaymentOperationRecord | Horizon.ServerApi.PathPaymentStrictSendOperationRecord;

/** Turns a Horizon record into an IncomingPayment, or null if it is not USDC sent to the anchor. */
export function toIncoming(record: Horizon.ServerApi.OperationRecord, anchor: string, usdcIssuer: string): IncomingPayment | null {
  if (record.type !== "payment" && record.type !== "path_payment_strict_receive" && record.type !== "path_payment_strict_send") return null;
  const p = record as PaymentRecord;
  if (!p.transaction_successful || p.to !== anchor) return null;
  if (p.asset_type === "native" || p.asset_code !== "USDC" || p.asset_issuer !== usdcIssuer) return null;
  const muxed = (p as { to_muxed_id?: string }).to_muxed_id;
  return {
    operationId: p.id,
    pagingToken: p.paging_token,
    txHash: p.transaction_hash,
    from: p.from,
    muxId: muxed === undefined ? null : BigInt(muxed),
    amountUsdc: parseUsdc(p.amount),
    receivedAt: new Date(p.created_at),
  };
}

export interface WatcherOptions {
  readonly db: Db;
  readonly horizon: Horizon.Server;
  readonly anchorAccount: string;
  readonly usdcIssuer: string;
  readonly cursorName?: string;
  readonly log?: (message: string) => void;
}

/**
 * Polls Horizon for payments to the anchor from the saved cursor. Polling,
 * not streaming: a restart or a dropped connection simply resumes from the
 * last committed cursor. Returns how many records were read.
 */
export async function pollDeposits(options: WatcherOptions): Promise<number> {
  const cursorName = options.cursorName ?? `deposits:${options.anchorAccount}`;
  let cursor = await getCursor(options.db, cursorName);
  if (cursor === null) {
    // First run: start after the latest existing payment, not from the
    // account's whole history. Saved before reading so nothing is skipped.
    const latest = await options.horizon.payments().forAccount(options.anchorAccount).order("desc").limit(1).call();
    cursor = latest.records[0]?.paging_token ?? "0";
    await setCursor(options.db, cursorName, cursor);
  }
  const page = await options.horizon.payments().forAccount(options.anchorAccount).cursor(cursor).order("asc").limit(200).call();
  for (const record of page.records) {
    const incoming = toIncoming(record, options.anchorAccount, options.usdcIssuer);
    if (incoming === null) {
      await setCursor(options.db, cursorName, record.paging_token);
      continue;
    }
    const decision = await applyPayment(options.db, cursorName, incoming);
    if (decision) options.log?.(`deposit ${incoming.txHash.slice(0, 12)} to mux ${incoming.muxId ?? "none"}: ${decision.kind}${decision.kind === "refund" ? ` (${decision.reason})` : ""}`);
  }
  return page.records.length;
}
