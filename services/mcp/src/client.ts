// A small client for the Payline API's keyless routes. The MCP server is a
// thin layer over these: it holds no wallet, no API key and no secret, and it
// signs nothing. Money moves only when an agent's own wallet pays an x402
// payment requirement.

/** An error the API answered with, passed to the agent as it is. */
export class PaylineError extends Error {
  override readonly name = "PaylineError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PaylineClientOptions {
  /** API base URL, e.g. http://localhost:8788 (no /v1). */
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** The caller of one tool call, passed on so the API's per-caller limits count agents, not the MCP server. */
export interface CallContext {
  readonly callerIp?: string;
}

type Json = Record<string, unknown>;

export interface X402Answer {
  /** 402: pay these requirements; 200: paid; 202: a payment for this payout is settling. */
  readonly status: 200 | 202 | 402;
  readonly body: Json;
  /** The base64 PAYMENT-REQUIRED header (402) or PAYMENT-RESPONSE header (200). */
  readonly header: string | null;
}

export interface PayoutRequest {
  readonly amount_ngn: string;
  readonly bank_code: string;
  readonly account_number: string;
  readonly reference: string;
  readonly refund_to: string;
}

export class PaylineClient {
  readonly baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(o: PaylineClientOptions) {
    this.baseUrl = o.baseUrl.replace(/\/+$/, "");
    this.#fetch = o.fetch ?? fetch;
    this.#timeoutMs = o.timeoutMs ?? 30_000;
  }

  async listBanks(ctx: CallContext = {}): Promise<{ code: string; name: string }[]> {
    const body = await this.#json("GET", "/v1/banks", ctx);
    const data = body["data"];
    if (!Array.isArray(data)) throw new PaylineError(502, "upstream_error", "the API answered with no bank list");
    return data as { code: string; name: string }[];
  }

  resolveAccount(bankCode: string, accountNumber: string, ctx: CallContext = {}): Promise<Json> {
    return this.#json("POST", "/v1/public/bank-accounts/resolve", ctx, { bank_code: bankCode, account_number: accountNumber });
  }

  price(amountNgn: string, ctx: CallContext = {}): Promise<Json> {
    return this.#json("GET", `/v1/public/price?${new URLSearchParams({ amount_ngn: amountNgn }).toString()}`, ctx);
  }

  /** POST /v1/x402/payouts, with the agent's signed payment when it has one. */
  async x402Payout(request: PayoutRequest, paymentSignature: string | undefined, ctx: CallContext = {}): Promise<X402Answer> {
    const res = await this.#send("POST", "/v1/x402/payouts", ctx, request, paymentSignature ? { "payment-signature": paymentSignature } : {});
    const body = await this.#parse(res);
    if (res.status === 402) return { status: 402, body, header: res.headers.get("payment-required") };
    if (res.status === 200 || res.status === 202) return { status: res.status, body, header: res.headers.get("payment-response") };
    throw errorFrom(res.status, body);
  }

  getPayout(id: string, ctx: CallContext = {}): Promise<Json> {
    return this.#json("GET", `/v1/x402/payouts/${encodeURIComponent(id)}`, ctx);
  }

  getReceipt(id: string, ctx: CallContext = {}): Promise<Json> {
    return this.#json("GET", `/v1/x402/payouts/${encodeURIComponent(id)}/receipt`, ctx);
  }

  async #json(method: string, path: string, ctx: CallContext, body?: unknown): Promise<Json> {
    const res = await this.#send(method, path, ctx, body);
    const parsed = await this.#parse(res);
    if (!res.ok) throw errorFrom(res.status, parsed);
    return parsed;
  }

  async #send(method: string, path: string, ctx: CallContext, body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json", ...extra };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (ctx.callerIp) headers["x-forwarded-for"] = ctx.callerIp;
    try {
      return await this.#fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(this.#timeoutMs),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new PaylineError(503, "api_unavailable", `the Payline API could not be reached: ${(error as Error).message}`);
    }
  }

  async #parse(res: Response): Promise<Json> {
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Json;
    } catch {
      // fall through
    }
    throw new PaylineError(502, "upstream_error", `the Payline API answered ${res.status} with something that is not a JSON object`);
  }
}

function errorFrom(status: number, body: Json): PaylineError {
  const code = typeof body["code"] === "string" ? body["code"] : "upstream_error";
  const message = typeof body["message"] === "string" ? body["message"] : `the Payline API answered ${status}`;
  return new PaylineError(status, code, message);
}
