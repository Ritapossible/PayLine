import createClient, { type Client } from "openapi-fetch";
import type { components, operations, paths } from "./schema.js";

type Schemas = components["schemas"];
export type Bank = Schemas["Bank"];
export type Quote = Schemas["Quote"];
export type Payout = Schemas["Payout"];
export type PayoutStatus = Schemas["PayoutStatus"];
export type Receipt = Schemas["Receipt"];
export type ResolvedAccount = components["responses"]["ResolvedAccount"]["content"]["application/json"];
export type ErrorCode = Schemas["Error"]["code"];
export type QuoteInput = NonNullable<operations["createQuote"]["requestBody"]>["content"]["application/json"];
export type PayoutInput = NonNullable<operations["createPayout"]["requestBody"]>["content"]["application/json"];
export type BankAccountInput = Schemas["BankAccountInput"];
export type ListPayoutsQuery = NonNullable<operations["listPayouts"]["parameters"]["query"]>;

/** An error answer from the API: the HTTP status and the API's `{ code, message }`. */
export class PaylineError extends Error {
  override readonly name = "PaylineError";
  constructor(
    readonly status: number,
    readonly code: ErrorCode | "network_error",
    message: string,
  ) {
    super(message);
  }
}

export interface PaylineOptions {
  /** A `pl_test_` API key, or a dashboard session token. */
  apiKey?: string;
  /** Defaults to http://localhost:8788. */
  baseUrl?: string;
  /** A fetch to use in place of the global one (tests, proxies, edge runtimes). */
  fetch?: (request: Request) => Promise<Response>;
}

interface Answer<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

async function unwrap<T>(pending: Promise<Answer<T>>): Promise<T> {
  let answer: Answer<T>;
  try {
    answer = await pending;
  } catch (cause) {
    throw new PaylineError(0, "network_error", cause instanceof Error ? cause.message : String(cause));
  }
  if (answer.response.ok && answer.error === undefined) return answer.data as T;
  const body = answer.error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof body?.code === "string" ? (body.code as ErrorCode) : "internal";
  const message = typeof body?.message === "string" ? body.message : `HTTP ${answer.response.status}`;
  throw new PaylineError(answer.response.status, code, message);
}

/**
 * The Payline REST API with an API key. Each method returns the API's answer
 * or throws a PaylineError. `raw` reaches every route in openapi.yaml with
 * full types, for the routes that take a dashboard session (payroll, webhook
 * endpoints, API keys).
 */
export class Payline {
  readonly raw: Client<paths>;

  constructor(options: PaylineOptions = {}) {
    const headers: Record<string, string> = {};
    if (options.apiKey) headers["authorization"] = `Bearer ${options.apiKey}`;
    this.raw = createClient<paths>({
      baseUrl: (options.baseUrl ?? "http://localhost:8788").replace(/\/+$/, ""),
      headers,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  readonly banks = {
    /** Nigerian banks the sandbox bank can pay. */
    list: async (): Promise<Bank[]> => (await unwrap(this.raw.GET("/v1/banks"))).data,
  };

  readonly bankAccounts = {
    /** The account name the bank has for an account number, before any money moves. */
    resolve: (input: BankAccountInput): Promise<ResolvedAccount> => unwrap(this.raw.POST("/v1/bank-accounts/resolve", { body: input })),
  };

  readonly quotes = {
    /** A firm quote: the naira the bank account gets, the USDC to send and the fee on its own line. */
    create: (input: QuoteInput): Promise<Quote> => unwrap(this.raw.POST("/v1/quotes", { body: input })),
    get: (id: string): Promise<Quote> => unwrap(this.raw.GET("/v1/quotes/{id}", { params: { path: { id } } })),
  };

  readonly payouts = {
    /** A payout from a quote. Sending the same `reference` again returns the same payout. */
    create: (input: PayoutInput): Promise<Payout> => unwrap(this.raw.POST("/v1/payouts", { body: input })),
    get: (id: string): Promise<Payout> => unwrap(this.raw.GET("/v1/payouts/{id}", { params: { path: { id } } })),
    /** One page of payouts, newest first. */
    list: (query: ListPayoutsQuery = {}): Promise<{ data: Payout[]; next_cursor: string | null }> =>
      unwrap(this.raw.GET("/v1/payouts", { params: { query } })),
    /** Every payout, newest first, fetching pages as they are read. */
    all: async function* (this: Payline, query: Omit<ListPayoutsQuery, "cursor"> = {}): AsyncGenerator<Payout> {
      let cursor: string | null | undefined;
      do {
        const page = await this.payouts.list({ ...query, ...(cursor ? { cursor } : {}) });
        yield* page.data;
        cursor = page.next_cursor;
      } while (cursor);
    }.bind(this),
    /** Payouts as CSV, for accounting. */
    csv: async (): Promise<string> => unwrap(this.raw.GET("/v1/payouts.csv", { parseAs: "text" })) as Promise<string>,
  };

  readonly receipts = {
    /** The rate receipt with the contract's own record next to ours. */
    get: (id: string): Promise<Receipt> => unwrap(this.raw.GET("/v1/receipts/{id}", { params: { path: { id } } })),
    /** Any payout's receipt by its id, with no key: the link to share with a payee. 404 until the receipt is on-chain. */
    public: (id: string): Promise<Receipt> => unwrap(this.raw.GET("/v1/public/receipts/{id}", { params: { path: { id } } })),
  };
}
