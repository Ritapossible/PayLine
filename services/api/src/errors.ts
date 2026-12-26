/** The error codes the API returns, with their HTTP status (see API.md). */
export const ERROR_STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  invalid_key: 401,
  forbidden: 403,
  not_found: 404,
  quote_expired: 410,
  identity_in_use: 409,
  email_in_use: 409,
  identity_conflict: 409,
  idempotency_conflict: 409,
  quote_used: 409,
  reference_used: 409,
  account_not_found: 422,
  invalid_amount: 422,
  over_payment_limit: 422,
  over_daily_limit: 422,
  over_key_limit: 422,
  payer_busy: 409,
  destination_changed: 409,
  transaction_expired: 410,
  transaction_mismatch: 422,
  fee_bump_required: 422,
  payee_not_ready: 422,
  treasury_short: 422,
  over_wallet_limit: 422,
  bank_account_unknown: 422,
  too_many_keys: 422,
  too_many_endpoints: 422,
  too_many_funding_intents: 422,
  account_not_ready: 422,
  funding_not_retryable: 409,
  burn_already_linked: 409,
  invalid_claim: 400,
  receipt_not_paid: 409,
  receipt_not_committed: 409,
  demo_not_ready: 409,
  invite_already_sent: 409,
  payee_state: 409,
  claim_not_provable: 422,
  rate_limited: 429,
  relayer_budget_exceeded: 429,
  upstream_error: 502,
  bank_unavailable: 503,
  anchor_unavailable: 503,
  anchor_busy: 503,
  sign_in_unavailable: 503,
  chain_unavailable: 503,
  network_fee_too_high: 503,
  private_proofs_unavailable: 503,
  rate_check_failed: 503,
  x402_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** An error the caller can act on. Anything else is logged and answered as a 500. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
    /** Sent as Retry-After when set. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.status = ERROR_STATUS[code];
  }
}
