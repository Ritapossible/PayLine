export type BankRailErrorCode =
  /** Our own input checks failed before anything was sent. */
  | "invalid_request"
  /** The provider rejected the request body. */
  | "rejected"
  | "insufficient_balance"
  | "duplicate_reference"
  | "unauthorized"
  /** The provider could not be reached or answered 5xx/429. Safe to retry reads. */
  | "provider_unavailable"
  /**
   * A transfer was sent but no usable answer came back (timeout, network drop,
   * unreadable body). The money may or may not have moved: never resend; check
   * status with the same reference instead.
   */
  | "outcome_unknown"
  /** The provider answered with a body we do not understand. */
  | "unexpected_response"
  /** This configuration cannot do the operation (e.g. status checks without credentials). */
  | "not_supported";

export class BankRailError extends Error {
  override readonly name = "BankRailError";

  constructor(
    readonly code: BankRailErrorCode,
    message: string,
    readonly details: {
      readonly provider?: string;
      readonly httpStatus?: number;
      readonly providerCode?: string;
      readonly cause?: unknown;
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
  }

  /** Whether repeating the same call is safe and may succeed. */
  get retryable(): boolean {
    return this.code === "provider_unavailable";
  }

  /**
   * For a transfer: whether the provider plainly refused it, so no naira can
   * have moved and the payer may be refunded. A duplicate reference means a
   * transfer with that reference already exists; a lost or unreadable answer
   * may hide an accepted one. Those must be looked up, never refunded.
   */
  get transferRefused(): boolean {
    return this.code === "invalid_request" || this.code === "rejected" || this.code === "insufficient_balance" || this.code === "unauthorized";
  }
}
