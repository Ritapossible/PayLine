// The API talks to the anchor the way any Stellar client would: SEP-10 to sign
// in, SEP-38 for a firm quote, then the anchor's payout endpoint. Nothing here
// reaches into the anchor's database, so a licensed anchor can replace ours.
import { Keypair, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { decodeJwt } from "jose";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, parseUnits } from "@payline/shared";

export class AnchorError extends Error {
  override readonly name = "AnchorError";
  constructor(
    /** HTTP status from the anchor, or 0 when it could not be reached. */
    readonly status: number,
    readonly code: string,
    message: string,
    /** From the anchor's Retry-After header, when it sent one (429). */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
  /** The anchor was unreachable, busy (429) or failed on its side: safe to try again later. */
  get transient(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export interface AnchorQuote {
  readonly id: string;
  readonly expiresAt: Date;
  readonly amountKobo: bigint;
  readonly payUsdc: bigint;
  readonly feeUsdc: bigint;
  readonly totalUsdc: bigint;
  readonly bank: { readonly code: string; readonly name: string; readonly accountMasked: string; readonly accountName: string };
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly gapBps: number;
}

/** An indicative SEP-38 price: what a payout of this size would cost now. Not firm; moves no money. */
export interface AnchorPrice {
  readonly amountKobo: bigint;
  readonly payUsdc: bigint;
  readonly feeUsdc: bigint;
  readonly totalUsdc: bigint;
}

export type AnchorPayoutStatus = "awaiting_funds" | "funded" | "settled" | "paying_bank" | "paid" | "expired" | "refunding" | "refunded" | "needs_support";
const STATUSES = new Set<string>(["awaiting_funds", "funded", "settled", "paying_bank", "paid", "expired", "refunding", "refunded", "needs_support"]);

export interface AnchorPayout {
  readonly id: string;
  readonly status: AnchorPayoutStatus;
  readonly quoteId: string;
  readonly reference: string;
  readonly depositAddress: string;
  readonly fundsDeadline: Date;
  readonly totalUsdc: bigint;
  readonly refundTo: string | null;
  readonly depositTx: string | null;
  readonly receiptTx: string | null;
  readonly refundTx: string | null;
  readonly bankStatus: string | null;
  readonly bankTransferId: string | null;
  readonly bankReference: string | null;
  readonly failure: string | null;
  /** When the anchor last changed this payout, by its own clock; null when it does not say. Orders two reads. */
  readonly updatedAt: Date | null;
}

export interface AnchorClientOptions {
  /** Anchor base URL, e.g. http://localhost:8787. */
  readonly baseUrl: string;
  /** The API's own Stellar key for SEP-10 at the anchor. Holds no money. */
  readonly key: Keypair;
  readonly networkPassphrase: string;
  /** The anchor's SEP-10 signing key; challenges signed by anyone else are refused. Leave out to use `discover`. */
  readonly anchorSigningKey?: string;
  readonly homeDomain?: string;
  /**
   * Reads the signing key and home domain (stellar.toml) at the first sign-in
   * instead of at start, so the API starts and serves while the anchor is
   * down. A failed read is tried again at the next call.
   */
  readonly discover?: () => Promise<{ signingKey: string; homeDomain: string }>;
  readonly usdcAsset: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

// ---- response checks: the anchor is another service, so nothing is trusted by shape alone ----

type Json = Record<string, unknown>;
const obj = (v: unknown, at: string): Json => {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Json;
  throw new AnchorError(502, "unexpected_response", `anchor response: ${at} is not an object`);
};
const str = (o: Json, k: string): string => {
  const v = o[k];
  if (typeof v === "string" && v.length > 0) return v;
  throw new AnchorError(502, "unexpected_response", `anchor response: ${k} is missing`);
};
const optStr = (o: Json, k: string): string | null => {
  const v = o[k];
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  throw new AnchorError(502, "unexpected_response", `anchor response: ${k} is not a string`);
};
const int = (o: Json, k: string): number => {
  const v = o[k];
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  throw new AnchorError(502, "unexpected_response", `anchor response: ${k} is not an integer`);
};
const amount = (o: Json, k: string, decimals: number): bigint => {
  try {
    return parseUnits(str(o, k), decimals);
  } catch (error) {
    if (error instanceof AnchorError) throw error;
    throw new AnchorError(502, "unexpected_response", `anchor response: ${k} is not an amount`);
  }
};
const date = (o: Json, k: string): Date => {
  const d = new Date(str(o, k));
  if (Number.isNaN(d.getTime())) throw new AnchorError(502, "unexpected_response", `anchor response: ${k} is not a date`);
  return d;
};
const optDate = (o: Json, k: string): Date | null => (o[k] === null || o[k] === undefined ? null : date(o, k));

export function parseQuote(body: unknown): AnchorQuote {
  const q = obj(body, "quote");
  const bank = obj(q["payline_bank"], "payline_bank");
  const rates = obj(q["payline_rates"], "payline_rates");
  const fee = obj(q["fee"], "fee");
  const totalUsdc = amount(q, "sell_amount", USDC_DECIMALS);
  const feeUsdc = amount(fee, "total", USDC_DECIMALS);
  if (feeUsdc < 0n || feeUsdc > totalUsdc) throw new AnchorError(502, "unexpected_response", "anchor response: fee is larger than the total");
  return {
    id: str(q, "id"),
    expiresAt: date(q, "expires_at"),
    amountKobo: amount(q, "buy_amount", NGN_DECIMALS),
    payUsdc: totalUsdc - feeUsdc,
    feeUsdc,
    totalUsdc,
    bank: { code: str(bank, "code"), name: str(bank, "name"), accountMasked: str(bank, "account_number"), accountName: str(bank, "account_name") },
    executedRate: amount(rates, "executed_rate", 7),
    referenceRate: amount(rates, "reference_rate", 7),
    referenceDate: str(rates, "reference_date"),
    gapBps: int(rates, "gap_bps"),
  };
}

export function parsePrice(body: unknown): AnchorPrice {
  const p = obj(body, "price");
  const fee = obj(p["fee"], "fee");
  const totalUsdc = amount(p, "sell_amount", USDC_DECIMALS);
  const feeUsdc = amount(fee, "total", USDC_DECIMALS);
  if (feeUsdc < 0n || feeUsdc > totalUsdc) throw new AnchorError(502, "unexpected_response", "anchor response: fee is larger than the total");
  return { amountKobo: amount(p, "buy_amount", NGN_DECIMALS), payUsdc: totalUsdc - feeUsdc, feeUsdc, totalUsdc };
}

export function parsePayout(body: unknown): AnchorPayout {
  const p = obj(body, "payout");
  const funding = obj(p["funding"], "funding");
  const stellar = obj(p["stellar"], "stellar");
  const bank = obj(p["bank"], "bank");
  const status = str(p, "status");
  if (!STATUSES.has(status)) throw new AnchorError(502, "unexpected_response", `anchor response: unknown status ${status}`);
  return {
    id: str(p, "id"),
    status: status as AnchorPayoutStatus,
    quoteId: str(p, "quote_id"),
    reference: str(p, "reference"),
    depositAddress: str(funding, "deposit_address"),
    fundsDeadline: date(funding, "funds_deadline"),
    totalUsdc: amount(p, "total_usdc", USDC_DECIMALS),
    refundTo: optStr(p, "refund_to"),
    depositTx: optStr(stellar, "deposit_tx"),
    receiptTx: optStr(stellar, "receipt_tx"),
    refundTx: optStr(stellar, "refund_tx"),
    bankStatus: optStr(bank, "status"),
    bankTransferId: optStr(bank, "transfer_id"),
    bankReference: optStr(bank, "reference"),
    failure: optStr(p, "failure"),
    updatedAt: optDate(p, "updated_at"),
  };
}

/** A bank account the anchor checked and stored under its on-chain bank_ref. */
export interface AnchorBankAccount {
  /** 64 lowercase hex characters: HMAC-SHA256 of bank code and account number, as on-chain. */
  readonly bankRef: string;
  readonly bankCode: string;
  readonly bankName: string;
  readonly accountMasked: string;
  readonly accountName: string;
}

/** A firm quote for one payroll naira leg: exactly `sellUsdc` for `amountKobo`. No fee inside. */
export interface AnchorPayrollQuote {
  readonly id: string;
  readonly expiresAt: Date;
  readonly sellUsdc: bigint;
  readonly amountKobo: bigint;
  readonly bankRef: string;
  readonly executedRate: bigint;
  readonly referenceRate: bigint;
  readonly referenceDate: string;
  readonly gapBps: number;
}

export type AnchorLegStatus = "awaiting_receipt" | "settled" | "paying_bank" | "paid" | "refunding" | "refunded" | "abandoned" | "needs_support";
const LEG_STATUSES = new Set<string>(["awaiting_receipt", "settled", "paying_bank", "paid", "refunding", "refunded", "abandoned", "needs_support"]);

export interface AnchorPayrollLeg {
  readonly payeeId: number;
  readonly quoteId: string;
  readonly status: AnchorLegStatus;
  /** The bank's id for the transfer, set as soon as the anchor has sent it. */
  readonly bankTransferId: string | null;
  readonly bankReference: string | null;
  readonly refundTx: string | null;
  readonly failure: string | null;
}

const HEX32 = /^[0-9a-f]{64}$/;

export function parseBankAccount(body: unknown): AnchorBankAccount {
  const b = obj(body, "bank account");
  const bankRef = str(b, "bank_ref");
  if (!HEX32.test(bankRef)) throw new AnchorError(502, "unexpected_response", "anchor response: bank_ref is not 32 bytes of hex");
  return { bankRef, bankCode: str(b, "bank_code"), bankName: str(b, "bank_name"), accountMasked: str(b, "account_number"), accountName: str(b, "account_name") };
}

export function parsePayrollQuote(body: unknown): AnchorPayrollQuote {
  const q = obj(body, "payroll quote");
  const rates = obj(q["payline_rates"], "payline_rates");
  if (q["kind"] !== "payroll") throw new AnchorError(502, "unexpected_response", "anchor response: not a payroll quote");
  const bankRef = str(q, "bank_ref");
  if (!HEX32.test(bankRef)) throw new AnchorError(502, "unexpected_response", "anchor response: bank_ref is not 32 bytes of hex");
  return {
    id: str(q, "id"),
    expiresAt: date(q, "expires_at"),
    sellUsdc: amount(q, "sell_amount", USDC_DECIMALS),
    amountKobo: amount(q, "buy_amount", NGN_DECIMALS),
    bankRef,
    executedRate: amount(rates, "executed_rate", 7),
    referenceRate: amount(rates, "reference_rate", 7),
    referenceDate: str(rates, "reference_date"),
    gapBps: int(rates, "gap_bps"),
  };
}

export function parsePayrollLegs(body: unknown): AnchorPayrollLeg[] {
  const legs = obj(body, "payroll legs")["legs"];
  if (!Array.isArray(legs)) throw new AnchorError(502, "unexpected_response", "anchor response: legs is not a list");
  return legs.map((raw, i) => {
    const l = obj(raw, `legs[${i}]`);
    const status = str(l, "status");
    if (!LEG_STATUSES.has(status)) throw new AnchorError(502, "unexpected_response", `anchor response: unknown leg status ${status}`);
    const bank = obj(l["bank"], "bank");
    return {
      payeeId: int(l, "payee_id"),
      quoteId: str(l, "quote_id"),
      status: status as AnchorLegStatus,
      bankTransferId: optStr(bank, "transfer_id"),
      bankReference: optStr(bank, "reference"),
      refundTx: optStr(l, "refund_tx"),
      failure: optStr(l, "failure"),
    };
  });
}

export class AnchorClient {
  readonly #o: AnchorClientOptions;
  readonly #fetch: typeof fetch;
  #token: { value: string; expiresAt: number } | null = null;
  #signingIn: Promise<string> | null = null;
  #anchorIdentity: { signingKey: string; homeDomain: string } | null = null;

  constructor(options: AnchorClientOptions) {
    this.#o = { ...options, baseUrl: options.baseUrl.replace(/\/+$/, "") };
    this.#fetch = options.fetch ?? fetch;
  }

  createQuote(input: { amountKobo: bigint; bankCode: string; accountNumber: string }): Promise<AnchorQuote> {
    return this.#authed("POST", "/sep38/quote", {
      sell_asset: this.#o.usdcAsset,
      buy_asset: "iso4217:NGN",
      buy_amount: formatUnits(input.amountKobo, NGN_DECIMALS, NGN_DECIMALS),
      context: "sep31",
      buy_delivery_method: "bank_account",
      payline_bank_code: input.bankCode,
      payline_account_number: input.accountNumber,
    }).then(parseQuote);
  }

  /**
   * SEP-38 GET /price: indicative, creates nothing at the anchor. It needs no
   * sign-in, but the API sends its token anyway: the anchor then counts it as
   * its API client, not against the per-address limit every caller shares.
   */
  async indicativePrice(amountKobo: bigint): Promise<AnchorPrice> {
    const query = new URLSearchParams({
      sell_asset: this.#o.usdcAsset,
      buy_asset: "iso4217:NGN",
      buy_amount: formatUnits(amountKobo, NGN_DECIMALS, NGN_DECIMALS),
      context: "sep31",
    });
    return parsePrice(await this.#authed("GET", `/sep38/price?${query.toString()}`));
  }

  /** Idempotent at the anchor: the same reference returns the same payout. */
  createPayout(input: { quoteId: string; reference: string; refundTo?: string }): Promise<AnchorPayout> {
    return this.#authed("POST", "/payouts", {
      quote_id: input.quoteId,
      reference: input.reference,
      ...(input.refundTo === undefined ? {} : { refund_to: input.refundTo }),
    }).then(parsePayout);
  }

  /**
   * x402: names the wallet whose plain transfer to the anchor's G address funds
   * this payout, and once settled the transaction itself. Idempotent.
   */
  expectPayer(id: string, payer: string, transaction?: string): Promise<AnchorPayout> {
    return this.#authed("PUT", `/payouts/${encodeURIComponent(id)}/payer`, { payer, ...(transaction === undefined ? {} : { transaction }) }).then(parsePayout);
  }

  /** Clears the expected wallet of a payout still waiting for funds (the x402 settlement failed). */
  clearPayer(id: string): Promise<AnchorPayout> {
    return this.#authed("DELETE", `/payouts/${encodeURIComponent(id)}/payer`).then(parsePayout);
  }

  getPayout(id: string): Promise<AnchorPayout> {
    return this.#authed("GET", `/payouts/${encodeURIComponent(id)}`).then(parsePayout);
  }

  /** Checks the account with the bank and returns its on-chain bank_ref. Idempotent. */
  registerBankAccount(input: { bankCode: string; accountNumber: string }): Promise<AnchorBankAccount> {
    return this.#authed("POST", "/bank-accounts", { bank_code: input.bankCode, account_number: input.accountNumber }).then(parseBankAccount);
  }

  /** A bank account we registered earlier, by its bank_ref; null when the anchor does not know it for us. */
  async getBankAccount(bankRef: string): Promise<AnchorBankAccount | null> {
    try {
      return parseBankAccount(await this.#authed("GET", `/bank-accounts/${encodeURIComponent(bankRef)}`));
    } catch (error) {
      if (error instanceof AnchorError && error.status === 404) return null;
      throw error;
    }
  }

  createPayrollQuote(input: { sellUsdc: bigint; bankRef: string }): Promise<AnchorPayrollQuote> {
    return this.#authed("POST", "/payroll/quotes", {
      sell_asset: this.#o.usdcAsset,
      sell_amount: formatUnits(input.sellUsdc, USDC_DECIMALS, USDC_DECIMALS),
      bank_ref: input.bankRef,
    }).then(parsePayrollQuote);
  }

  /** Tells the anchor which legs of a landed run_payroll chunk to pay. Idempotent. */
  registerPayrollLegs(input: { runId: bigint; chunk: number; legs: readonly { payeeId: number; quoteId: string }[] }): Promise<AnchorPayrollLeg[]> {
    return this.#authed("POST", "/payroll/legs", {
      run_id: input.runId.toString(),
      chunk: input.chunk,
      legs: input.legs.map((l) => ({ payee_id: l.payeeId, quote_id: l.quoteId })),
    }).then(parsePayrollLegs);
  }

  getPayrollRun(runId: bigint): Promise<AnchorPayrollLeg[]> {
    return this.#authed("GET", `/payroll/runs/${runId.toString()}`).then(parsePayrollLegs);
  }

  async #authed(method: string, path: string, body?: unknown): Promise<unknown> {
    const first = await this.#request(method, path, body, await this.#currentToken());
    if (!needsSignIn(first)) return this.#result(first);
    // The token may have been revoked or the anchor restarted with a new secret: sign in again, once.
    this.#token = null;
    return this.#result(await this.#request(method, path, body, await this.#currentToken()));
  }

  #currentToken(): Promise<string> {
    if (this.#token && this.#token.expiresAt - 60_000 > Date.now()) return Promise.resolve(this.#token.value);
    // Concurrent callers share one sign-in.
    this.#signingIn ??= this.#signIn().finally(() => {
      this.#signingIn = null;
    });
    return this.#signingIn;
  }

  async #identity(): Promise<{ signingKey: string; homeDomain: string }> {
    if (this.#anchorIdentity) return this.#anchorIdentity;
    const { anchorSigningKey, homeDomain, discover } = this.#o;
    if (anchorSigningKey && homeDomain) {
      this.#anchorIdentity = { signingKey: anchorSigningKey, homeDomain };
    } else if (discover) {
      try {
        this.#anchorIdentity = await discover();
      } catch (error) {
        throw new AnchorError(0, "anchor_unavailable", `anchor stellar.toml could not be read: ${(error as Error).message}`);
      }
    } else {
      throw new Error("AnchorClient needs anchorSigningKey and homeDomain, or discover");
    }
    return this.#anchorIdentity;
  }

  async #signIn(): Promise<string> {
    const { key, networkPassphrase } = this.#o;
    const { signingKey: anchorSigningKey, homeDomain } = await this.#identity();
    const challenge = obj(await this.#result(await this.#request("GET", `/auth?account=${key.publicKey()}`)), "challenge");
    const xdr = str(challenge, "transaction");
    // Check the challenge really comes from the anchor and is for our account before signing it.
    try {
      const read = WebAuth.readChallengeTx(xdr, anchorSigningKey, networkPassphrase, homeDomain, homeDomain);
      if (read.clientAccountID !== key.publicKey()) throw new Error("challenge is for another account");
    } catch (error) {
      throw new AnchorError(502, "bad_challenge", `anchor sent an invalid SEP-10 challenge: ${(error as Error).message}`);
    }
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    tx.sign(key);
    const res = obj(await this.#result(await this.#request("POST", "/auth", { transaction: tx.toXDR() })), "token");
    const value = str(res, "token");
    const exp = decodeJwt(value).exp;
    this.#token = { value, expiresAt: typeof exp === "number" ? exp * 1000 : Date.now() + 5 * 60_000 };
    return value;
  }

  async #request(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: unknown; retryAfter?: number | null }> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers["authorization"] = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.#fetch(`${this.#o.baseUrl}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(this.#o.timeoutMs ?? 15_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new AnchorError(0, "anchor_unavailable", `anchor unreachable: ${(error as Error).message}`);
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      if (res.ok) throw new AnchorError(502, "unexpected_response", "anchor answered with something that is not JSON");
    }
    return { status: res.status, body: parsed, retryAfter: retryAfterSeconds(res.headers.get("retry-after")) };
  }

  #result(res: { status: number; body: unknown; retryAfter?: number | null }): unknown {
    if (res.status >= 200 && res.status < 300) return res.body;
    const b = res.body && typeof res.body === "object" ? (res.body as Json) : {};
    const code = typeof b["code"] === "string" ? b["code"] : "anchor_error";
    const message = typeof b["error"] === "string" ? b["error"] : `anchor answered ${res.status}`;
    throw new AnchorError(res.status, code, message, res.retryAfter ?? null);
  }
}

/** SEP-10/SEP-12/SEP-31: a missing, expired or revoked token is 403 `authentication_required` (401 from older anchors). */
function needsSignIn(res: { status: number; body: unknown }): boolean {
  if (res.status === 401) return true;
  if (res.status !== 403 || typeof res.body !== "object" || res.body === null) return false;
  return (res.body as { type?: unknown }).type === "authentication_required";
}

/** Retry-After in whole seconds (1 to 3600), from a number of seconds or an HTTP date; null when absent or unreadable. */
export function retryAfterSeconds(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  const seconds = /^\d+$/.test(trimmed) ? Number(trimmed) : Math.ceil((Date.parse(trimmed) - now) / 1000);
  if (!Number.isFinite(seconds)) return null;
  return Math.min(3600, Math.max(1, seconds));
}
