/**
 * Sandbox-only demo setting: SANDBOX_ASSUME_PAID_AFTER_SECONDS.
 *
 * Nomba's public sandbox accepts a transfer and returns its id, but without a
 * sandbox account it never reports a final status, so a payout would wait in
 * paying_bank for ever. With this setting on, and only while the bank rail has
 * no way to check status, a transfer the provider accepted (it has an id) is
 * treated as paid once it has waited that long. The bank reference written to
 * the receipt, on-chain included, starts with "sandbox-assumed-" and the bank
 * status reads "sandbox_assumed_paid", so nobody can mistake it for a bank's
 * confirmation. Off by default. Never use it with a real bank.
 */
import type { TransferResult } from "@payline/bank-rail";

export const SANDBOX_ASSUMED_STATUS = "sandbox_assumed_paid";
export const SANDBOX_ASSUMED_PREFIX = "sandbox-assumed-";

interface Waiting {
  readonly bankTransferId: string | null;
  readonly bankStatus: string | null;
  readonly updatedAt: Date;
}

/** The result to record when a waiting transfer may be treated as paid, or null to keep waiting. */
export function sandboxAssumedPaid(
  row: Waiting,
  o: { provider: string; reference: string; amountKobo: bigint; afterMs: number | undefined; now: Date; unsureStatuses: readonly string[] },
): TransferResult | null {
  if (!o.afterMs || o.afterMs <= 0) return null;
  if (row.bankTransferId === null || row.bankStatus === null || o.unsureStatuses.includes(row.bankStatus)) return null;
  if (o.now.getTime() - row.updatedAt.getTime() < o.afterMs) return null;
  return {
    provider: o.provider,
    reference: o.reference,
    providerId: `${SANDBOX_ASSUMED_PREFIX}${row.bankTransferId}`,
    state: "succeeded",
    providerStatus: SANDBOX_ASSUMED_STATUS,
    amountKobo: o.amountKobo,
  };
}
