import { BankRailError } from "./errors.js";
import type { Bank, BankRail, ResolvedAccount, TransferRequest, TransferResult, TransferState } from "./types.js";

export const NOMBA_SANDBOX_URL = "https://sandbox.nomba.com";

const PROVIDER = "nomba";
const NUBAN = /^\d{10}$/;
const BANK_CODE = /^\d{3,6}$/;
/** Nomba's merchantTxRef: we keep to a conservative, log-safe alphabet. */
const REFERENCE = /^[A-Za-z0-9_-]{6,64}$/;
/** ₦100,000,000 in kobo. Far above any sandbox payout; stops unit mistakes. */
const MAX_TRANSFER_KOBO = 10_000_000_000n;
/** Refresh the token this long before Nomba says it expires. */
const TOKEN_SKEW_MS = 60_000;

export interface NombaCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly accountId: string;
}

export interface NombaRailOptions {
  /** Defaults to the sandbox. Payline is testnet-only; there is no live default. */
  readonly baseUrl?: string;
  /**
   * Sandbox credentials. Without them Nomba's public sandbox still lists
   * banks, resolves names and accepts transfers, but final transfer status
   * (status checks and webhooks) needs an account.
   */
  readonly credentials?: NombaCredentials;
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

interface Envelope {
  readonly code?: unknown;
  readonly description?: unknown;
  readonly message?: unknown;
  readonly status?: unknown;
  readonly data?: unknown;
}

interface Token {
  readonly value: string;
  readonly expiresAtMs: number;
}

export class NombaRail implements BankRail {
  readonly provider = PROVIDER;
  readonly canQueryStatus: boolean;

  readonly #baseUrl: string;
  readonly #credentials: NombaCredentials | undefined;
  readonly #timeoutMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  #token: Token | undefined;
  #pendingToken: Promise<Token> | undefined;

  constructor(options: NombaRailOptions = {}) {
    this.#baseUrl = (options.baseUrl ?? NOMBA_SANDBOX_URL).replace(/\/+$/, "");
    this.#credentials = options.credentials;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.canQueryStatus = options.credentials !== undefined;
  }

  async listBanks(signal?: AbortSignal): Promise<readonly Bank[]> {
    const body = await this.#call("GET", "/v1/transfers/banks", undefined, signal);
    if (!Array.isArray(body.data)) throw unexpected("bank list is not an array");
    const banks: Bank[] = [];
    for (const item of body.data as unknown[]) {
      const code = field(item, "code");
      const name = field(item, "name");
      if (typeof code !== "string" || typeof name !== "string") throw unexpected("bank entry without code or name");
      const nipCode = field(item, "nipCode");
      banks.push(typeof nipCode === "string" ? { code, name, nipCode } : { code, name });
    }
    return banks;
  }

  async resolveAccount(bankCode: string, accountNumber: string, signal?: AbortSignal): Promise<ResolvedAccount> {
    checkBankCode(bankCode);
    checkAccountNumber(accountNumber);
    const body = await this.#call("POST", "/v1/transfers/bank/lookup", { accountNumber, bankCode }, signal);
    const accountName = field(body.data, "accountName");
    const echoed = field(body.data, "accountNumber");
    if (typeof accountName !== "string" || accountName.trim() === "") throw unexpected("lookup returned no account name");
    if (echoed !== accountNumber) throw unexpected("lookup answered for a different account number");
    return { bankCode, accountNumber, accountName: accountName.trim() };
  }

  async sendTransfer(request: TransferRequest, signal?: AbortSignal): Promise<TransferResult> {
    checkTransfer(request);
    const payload = {
      amount: koboToNairaNumber(request.amountKobo),
      accountNumber: request.accountNumber,
      accountName: request.accountName,
      bankCode: request.bankCode,
      merchantTxRef: request.reference,
      senderName: request.senderName,
      narration: request.narration,
    };

    let body: Envelope;
    let httpStatus: number;
    try {
      ({ body, httpStatus } = await this.#request("POST", "/v2/transfers/bank", payload, signal));
    } catch (error) {
      // The request may have reached Nomba. Resending could pay twice.
      if (error instanceof BankRailError && error.code === "provider_unavailable") {
        throw new BankRailError("outcome_unknown", `transfer ${request.reference}: no answer from Nomba; check status before any retry`, {
          provider: PROVIDER,
          cause: error,
        });
      }
      throw error;
    }

    // 201 "PROCESSING": accepted, final outcome arrives by webhook or status check.
    if (httpStatus === 201 || body.code === "201") {
      return {
        provider: PROVIDER,
        reference: request.reference,
        providerId: stringOrNull(field(body.data, "id")),
        state: "pending",
        providerStatus: stringOrNull(field(body.data, "status")) ?? "PROCESSING",
        amountKobo: request.amountKobo,
      };
    }
    if (httpStatus >= 400 || body.code !== "00") throw transferError(httpStatus, body, request.reference);
    return this.#toResult(request.reference, body.data, request.amountKobo);
  }

  async getTransfer(reference: string, signal?: AbortSignal): Promise<TransferResult> {
    if (!this.canQueryStatus) {
      throw new BankRailError("not_supported", "Nomba status checks need sandbox credentials", { provider: PROVIDER });
    }
    checkReference(reference);
    const query = new URLSearchParams({ merchantTxRef: reference });
    const body = await this.#call("GET", `/v1/transactions/accounts/single?${query.toString()}`, undefined, signal);
    const amount = field(body.data, "amount");
    if (typeof amount !== "number" && typeof amount !== "string") throw unexpected("transaction has no amount");
    return this.#toResult(reference, body.data, nairaToKobo(amount));
  }

  #toResult(reference: string, data: unknown, amountKobo: bigint): TransferResult {
    const providerStatus = field(data, "status");
    if (typeof providerStatus !== "string") throw unexpected("transfer has no status");
    return {
      provider: PROVIDER,
      reference,
      providerId: stringOrNull(field(data, "id")),
      state: mapStatus(providerStatus),
      providerStatus,
      amountKobo,
    };
  }

  /**
   * The headers that authenticate a request to Nomba (a fresh access token
   * and the account id), or none without credentials. A proved transfer
   * (ProvingRail) sends them as zkTLS secret headers.
   */
  async authHeaders(signal?: AbortSignal): Promise<Readonly<Record<string, string>>> {
    if (!this.#credentials) return {};
    return { Authorization: `Bearer ${(await this.#accessToken(signal)).value}`, accountId: this.#credentials.accountId };
  }

  /** A call whose non-success answer is an error. */
  async #call(method: "GET" | "POST", path: string, payload: unknown, signal?: AbortSignal): Promise<Envelope> {
    const { body, httpStatus } = await this.#request(method, path, payload, signal);
    if (httpStatus >= 400 || body.code !== "00") throw requestError(httpStatus, body);
    return body;
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<{ body: Envelope; httpStatus: number }> {
    const headers: Record<string, string> = { Accept: "application/json", ...(await this.authHeaders(signal)) };
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    return this.#send(method, path, headers, payload, signal);
  }

  async #send(
    method: "GET" | "POST",
    path: string,
    headers: Record<string, string>,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<{ body: Envelope; httpStatus: number }> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const init: RequestInit = {
      method,
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    };
    if (payload !== undefined) init.body = JSON.stringify(payload);

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, init);
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new BankRailError("provider_unavailable", `Nomba ${method} ${pathOnly(path)}: no response`, { provider: PROVIDER, cause });
    }

    if (response.status === 429 || response.status >= 500) {
      throw new BankRailError("provider_unavailable", `Nomba ${method} ${pathOnly(path)}: HTTP ${response.status}`, {
        provider: PROVIDER,
        httpStatus: response.status,
      });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw new BankRailError("provider_unavailable", `Nomba ${method} ${pathOnly(path)}: unreadable body (HTTP ${response.status})`, {
        provider: PROVIDER,
        httpStatus: response.status,
        cause,
      });
    }
    if (typeof body !== "object" || body === null) throw unexpected(`Nomba ${method} ${pathOnly(path)}: body is not an object`);
    return { body: body as Envelope, httpStatus: response.status };
  }

  async #accessToken(signal?: AbortSignal): Promise<Token> {
    if (this.#token && this.#token.expiresAtMs - TOKEN_SKEW_MS > this.#now()) return this.#token;
    // One refresh at a time; concurrent callers share it.
    this.#pendingToken ??= this.#issueToken(signal).finally(() => {
      this.#pendingToken = undefined;
    });
    this.#token = await this.#pendingToken;
    return this.#token;
  }

  async #issueToken(signal?: AbortSignal): Promise<Token> {
    const credentials = this.#credentials;
    if (!credentials) throw new BankRailError("not_supported", "no Nomba credentials configured", { provider: PROVIDER });
    const { body, httpStatus } = await this.#send(
      "POST",
      "/v1/auth/token/issue",
      { "Content-Type": "application/json", Accept: "application/json", accountId: credentials.accountId },
      { grant_type: "client_credentials", client_id: credentials.clientId, client_secret: credentials.clientSecret },
      signal,
    );
    if (httpStatus === 401 || httpStatus === 403) {
      throw new BankRailError("unauthorized", "Nomba refused the sandbox credentials", { provider: PROVIDER, httpStatus });
    }
    if (httpStatus >= 400 || body.code !== "00") throw requestError(httpStatus, body);
    const value = field(body.data, "access_token");
    const expiresAt = field(body.data, "expiresAt");
    if (typeof value !== "string" || value === "") throw unexpected("token response has no access_token");
    const expiresAtMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
    // If Nomba omits or garbles the expiry, assume a short life rather than forever.
    return { value, expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : this.#now() + 5 * 60_000 };
  }
}

/** Nomba transfer statuses, per its API reference. Unknown values are pending, as Nomba advises. */
export function mapStatus(status: string): TransferState {
  switch (status.toUpperCase()) {
    case "SUCCESS":
      return "succeeded";
    case "REFUND":
    case "REVERSED_BY_VENDOR":
      return "refunded";
    case "CANCELLED":
    case "PAYMENT_FAILED":
      return "failed";
    default:
      return "pending";
  }
}

/** Nomba takes naira in major units. Kobo are converted exactly via strings, never by float division. */
export function koboToNairaNumber(kobo: bigint): number {
  const naira = kobo / 100n;
  const rest = (kobo % 100n).toString().padStart(2, "0");
  return Number(`${naira.toString()}.${rest}`);
}

export function nairaToKobo(amount: number | string): bigint {
  const text = typeof amount === "number" ? amount.toFixed(2) : amount.trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw unexpected(`amount ${String(amount)} is not a naira value`);
  const [, whole = "0", fraction = ""] = match;
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

function checkTransfer(request: TransferRequest): void {
  checkReference(request.reference);
  checkBankCode(request.bankCode);
  checkAccountNumber(request.accountNumber);
  if (request.amountKobo <= 0n) invalid("amount must be positive");
  if (request.amountKobo > MAX_TRANSFER_KOBO) invalid("amount is above the sandbox transfer limit");
  if (request.accountName.trim() === "") invalid("account name is required");
  if (request.senderName.trim() === "") invalid("sender name is required");
  if (request.narration.length > 100) invalid("narration is longer than 100 characters");
}

function checkReference(reference: string): void {
  if (!REFERENCE.test(reference)) invalid("reference must be 6 to 64 letters, digits, _ or -");
}

function checkBankCode(bankCode: string): void {
  if (!BANK_CODE.test(bankCode)) invalid("bank code must be 3 to 6 digits");
}

function checkAccountNumber(accountNumber: string): void {
  if (!NUBAN.test(accountNumber)) invalid("account number must be 10 digits");
}

function invalid(message: string): never {
  throw new BankRailError("invalid_request", message, { provider: PROVIDER });
}

function unexpected(message: string): BankRailError {
  return new BankRailError("unexpected_response", message, { provider: PROVIDER });
}

function describe(body: Envelope): string {
  const text = typeof body.description === "string" ? body.description : typeof body.message === "string" ? body.message : "";
  return text || "no description";
}

function requestError(httpStatus: number, body: Envelope): BankRailError {
  const providerCode = typeof body.code === "string" ? body.code : undefined;
  const details = { provider: PROVIDER, httpStatus, ...(providerCode === undefined ? {} : { providerCode }) };
  if (httpStatus === 401 || httpStatus === 403) return new BankRailError("unauthorized", `Nomba: ${describe(body)}`, details);
  return new BankRailError("rejected", `Nomba: ${describe(body)}`, details);
}

function transferError(httpStatus: number, body: Envelope, reference: string): BankRailError {
  const text = describe(body);
  const providerCode = typeof body.code === "string" ? body.code : undefined;
  const details = { provider: PROVIDER, httpStatus, ...(providerCode === undefined ? {} : { providerCode }) };
  if (/INSUFFICIENT/i.test(text)) return new BankRailError("insufficient_balance", `transfer ${reference}: ${text}`, details);
  if (/DUPLICATE|already (been )?used/i.test(text)) return new BankRailError("duplicate_reference", `transfer ${reference}: ${text}`, details);
  const base = requestError(httpStatus, body);
  return new BankRailError(base.code, `transfer ${reference}: ${text}`, details);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Drop the query string so references never land in error messages twice. */
function pathOnly(path: string): string {
  return path.split("?")[0] ?? path;
}
