/**
 * The bank side of a naira payout, independent of the provider behind it.
 *
 * The sandbox anchor talks only to this interface. On testnet it is backed by a
 * provider sandbox (Nomba); on mainnet a licensed off-ramp partner implements
 * the same contract, so nothing above it changes.
 */

export interface Bank {
  /** The provider's code for this bank, e.g. "058" for GTBank. */
  readonly code: string;
  readonly name: string;
  /** The NIBSS institution code, when the provider supplies one. */
  readonly nipCode?: string;
}

export interface ResolvedAccount {
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly accountName: string;
}

export interface TransferRequest {
  /**
   * Payline's unique reference for this payout. Sent to the provider as its
   * merchant reference and used to look the transfer up later.
   */
  readonly reference: string;
  /** Amount in kobo. Integer only; never a float. */
  readonly amountKobo: bigint;
  readonly bankCode: string;
  readonly accountNumber: string;
  /**
   * The name shown to the payer when the quote was made. The transfer uses
   * this name rather than looking it up again, so what the payer approved is
   * what the provider receives.
   */
  readonly accountName: string;
  readonly narration: string;
  readonly senderName: string;
  /**
   * The receipt this transfer pays. When set and the rail proves transfers
   * (ProvingRail), the transfer goes through a zkTLS attestor and the result
   * carries the proof; `reference` must then be `provedReference(proofSource)`.
   */
  readonly proofSource?: ReceiptRef;
}

/** Which receipt a transfer belongs to, as the registry keys it. */
export type ReceiptRef = { readonly kind: "payout"; readonly payoutId: bigint } | { readonly kind: "payroll"; readonly runId: bigint; readonly payeeId: number };

/**
 * Where a transfer stands, as reported by the provider. Payline never decides
 * a final state itself: `succeeded`, `failed` and `refunded` only come from
 * the provider's response, status check or webhook.
 */
export type TransferState = "pending" | "succeeded" | "failed" | "refunded";

export interface TransferResult {
  readonly provider: string;
  readonly reference: string;
  /** The provider's own transaction id, when it returned one. */
  readonly providerId: string | null;
  readonly state: TransferState;
  /** The provider's status string, kept verbatim for receipts and support. */
  readonly providerStatus: string;
  readonly amountKobo: bigint;
  /** A zkTLS proof of the provider's answer, when the transfer was proved. */
  readonly proof?: ReclaimProof;
}

export interface BankRail {
  readonly provider: string;
  /** Whether `getTransfer` can report a final state with this configuration. */
  readonly canQueryStatus: boolean;
  listBanks(signal?: AbortSignal): Promise<readonly Bank[]>;
  resolveAccount(bankCode: string, accountNumber: string, signal?: AbortSignal): Promise<ResolvedAccount>;
  sendTransfer(request: TransferRequest, signal?: AbortSignal): Promise<TransferResult>;
  getTransfer(reference: string, signal?: AbortSignal): Promise<TransferResult>;
}

/** A Reclaim zkTLS proof as zkFetch returns it (the fields Payline reads). */
export interface ReclaimProof {
  readonly claimData: {
    readonly provider: string;
    readonly parameters: string;
    readonly owner: string;
    readonly timestampS: number;
    readonly context: string;
    readonly identifier: string;
    readonly epoch: number;
  };
  readonly signatures: readonly string[];
  readonly extractedParameterValues: Readonly<Record<string, string>>;
}
