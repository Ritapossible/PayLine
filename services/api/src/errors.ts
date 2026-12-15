/** The error codes the API returns, with their HTTP status (see API.md). */
export const ERROR_STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  invalid_key: 401,
  forbidden: 403,
  not_found: 404,
  identity_in_use: 409,
  identity_conflict: 409,
  too_many_keys: 422,
  sign_in_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** An error the caller can act on. Anything else is logged and answered as a 500. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.status = ERROR_STATUS[code];
  }
}
