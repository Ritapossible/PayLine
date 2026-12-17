import { Payline, PaylineError } from "@payline/sdk";
import { bearerFetch } from "./auth-fetch";
import type {
  ApiKey,
  Bank,
  DestinationInput,
  Me,
  NewApiKey,
  PasskeyWallet,
  NewWebhookEndpoint,
  Payee,
  PayrollRun,
  Payout,
  Payslip,
  PayslipDetail,
  PreparedTransaction,
  Quote,
  Receipt,
  RegisteredBankAccount,
  ResolvedAccount,
  Treasury,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEvent,
} from "./types";

export interface BankAccountInput {
  bank_code: string;
  account_number: string;
}

/** What the passkey and its first signature give `POST /v1/passkey-wallet`, all base64url. */
export interface PasskeyWalletInput {
  credential_id: string;
  public_key: string;
  challenge: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
  daily_limit_usdc: string;
}

/** A signed transaction (Freighter), or signed authorization entries (a passkey wallet). */
export type SignedTransaction = { envelope: string } | { auth: string[] };

export interface PayrollLineInput {
  payee_id: number;
  gross_usdc: string;
}

/**
 * Everything the dashboard reads and writes. The live source calls the
 * PayLine API with the signed-in session; the sample source answers from
 * clearly labelled demo data, so every screen can be explored without a
 * wallet or a running API. Neither source computes money for the live
 * path: amounts, splits and quotes come from the API.
 */
export interface DataSource {
  readonly mode: "live" | "sample";
  me(): Promise<Me>;
  /** Links another sign-in (a Stellar session token or a Privy token) to this account. */
  linkSignInMethod(token: string): Promise<Me>;
  treasury(): Promise<Treasury>;
  banks(): Promise<Bank[]>;
  resolveAccount(input: BankAccountInput): Promise<ResolvedAccount>;
  createQuote(input: BankAccountInput & { amount_ngn: string }): Promise<Quote>;
  createPayout(input: { quote_id: string; reference: string }): Promise<Payout>;
  payout(id: string): Promise<Payout>;
  payouts(): Promise<Payout[]>;
  receipt(payoutId: string): Promise<Receipt>;
  payees(): Promise<Payee[]>;
  invitePayee(input: { owner: string; kind: "human" | "agent"; agent?: string }): Promise<PreparedTransaction>;
  registerBankAccount(input: BankAccountInput): Promise<RegisteredBankAccount>;
  acceptInvite(payeeId: number, destination: DestinationInput): Promise<PreparedTransaction>;
  setDestination(payeeId: number, destination: DestinationInput): Promise<PreparedTransaction>;
  payrollRuns(): Promise<PayrollRun[]>;
  previewPayroll(lines: PayrollLineInput[]): Promise<PayrollRun>;
  payrollRun(id: string): Promise<PayrollRun>;
  submitTransaction(id: string, signed: SignedTransaction): Promise<PreparedTransaction>;
  /** A one-time challenge the new passkey signs, proving it works before a wallet is made for it. */
  passkeyChallenge(): Promise<string>;
  /** Makes the signed-in person's passkey wallet on testnet and links it to their account. */
  createPasskeyWallet(input: PasskeyWalletInput): Promise<PasskeyWallet>;
  passkeyWallet(): Promise<PasskeyWallet>;
  /** Prepares a new daily limit for the wallet, for its passkey to sign. */
  setPasskeyWalletLimit(dailyLimitUsdc: string): Promise<PreparedTransaction>;
  payslips(): Promise<Payslip[]>;
  payslip(id: string): Promise<PayslipDetail>;
  apiKeys(): Promise<ApiKey[]>;
  createApiKey(name: string): Promise<NewApiKey>;
  revokeApiKey(id: string): Promise<ApiKey>;
  webhookEndpoints(): Promise<WebhookEndpoint[]>;
  createWebhookEndpoint(url: string, events?: WebhookEvent[]): Promise<NewWebhookEndpoint>;
  deleteWebhookEndpoint(id: string): Promise<WebhookEndpoint>;
  webhookDeliveries(id: string): Promise<WebhookDelivery[]>;
}

export const API_URL = (process.env["NEXT_PUBLIC_PAYLINE_API_URL"] ?? "http://localhost:8788").replace(/\/+$/, "");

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
  const code = typeof body?.code === "string" ? (body.code as PaylineError["code"]) : "internal";
  const message = typeof body?.message === "string" ? body.message : `HTTP ${answer.response.status}`;
  throw new PaylineError(answer.response.status, code, message);
}

/**
 * Calls the PayLine API as the signed-in person (bearer, never a cookie):
 * either a wallet session token, or a function that returns a fresh Privy
 * access token for each call.
 */
export class LiveSource implements DataSource {
  readonly mode = "live" as const;
  private readonly client: Payline;

  constructor(auth: string | (() => Promise<string>), baseUrl: string = API_URL) {
    this.client = typeof auth === "string" ? new Payline({ apiKey: auth, baseUrl }) : new Payline({ baseUrl, fetch: bearerFetch(auth) });
  }

  private get raw() {
    return this.client.raw;
  }

  me = () => unwrap(this.raw.GET("/v1/me"));
  linkSignInMethod = (token: string) => unwrap(this.raw.POST("/v1/me/sign-in-methods", { body: { token } }));
  treasury = () => unwrap(this.raw.GET("/v1/treasury"));
  banks = () => this.client.banks.list();
  resolveAccount = (input: BankAccountInput) => this.client.bankAccounts.resolve(input);
  createQuote = (input: BankAccountInput & { amount_ngn: string }) => this.client.quotes.create(input);
  createPayout = (input: { quote_id: string; reference: string }) => this.client.payouts.create(input);
  payout = (id: string) => this.client.payouts.get(id);
  payouts = async () => (await this.client.payouts.list({ limit: 50 })).data;
  receipt = (payoutId: string) => this.client.receipts.get(payoutId);
  payees = async () => (await unwrap(this.raw.GET("/v1/payees"))).data;
  invitePayee = (input: { owner: string; kind: "human" | "agent"; agent?: string }) => unwrap(this.raw.POST("/v1/payees", { body: input }));
  registerBankAccount = (input: BankAccountInput) => unwrap(this.raw.POST("/v1/bank-accounts", { body: input }));
  acceptInvite = (payeeId: number, destination: DestinationInput) =>
    unwrap(this.raw.POST("/v1/payees/{id}/accept", { params: { path: { id: String(payeeId) } }, body: destination }));
  setDestination = (payeeId: number, destination: DestinationInput) =>
    unwrap(this.raw.PUT("/v1/payees/{id}/destination", { params: { path: { id: String(payeeId) } }, body: destination }));
  payrollRuns = async () => (await unwrap(this.raw.GET("/v1/payroll-runs"))).data;
  previewPayroll = (lines: PayrollLineInput[]) => unwrap(this.raw.POST("/v1/payroll-runs", { body: { lines } }));
  payrollRun = (id: string) => unwrap(this.raw.GET("/v1/payroll-runs/{id}", { params: { path: { id } } }));
  submitTransaction = (id: string, signed: SignedTransaction) =>
    unwrap(this.raw.POST("/v1/transactions/{id}/submit", { params: { path: { id } }, body: signed }));
  passkeyChallenge = async () => (await unwrap(this.raw.POST("/v1/passkey-wallet/challenge"))).challenge;
  createPasskeyWallet = (input: PasskeyWalletInput) => unwrap(this.raw.POST("/v1/passkey-wallet", { body: input }));
  passkeyWallet = () => unwrap(this.raw.GET("/v1/passkey-wallet"));
  setPasskeyWalletLimit = (dailyLimitUsdc: string) => unwrap(this.raw.PUT("/v1/passkey-wallet/limit", { body: { daily_limit_usdc: dailyLimitUsdc } }));
  payslips = async () => (await unwrap(this.raw.GET("/v1/payslips"))).data;
  payslip = (id: string) => unwrap(this.raw.GET("/v1/payslips/{id}", { params: { path: { id } } }));
  apiKeys = async () => (await unwrap(this.raw.GET("/v1/api-keys"))).data;
  createApiKey = (name: string) => unwrap(this.raw.POST("/v1/api-keys", { body: { name } }));
  revokeApiKey = (id: string) => unwrap(this.raw.DELETE("/v1/api-keys/{id}", { params: { path: { id } } }));
  webhookEndpoints = async () => (await unwrap(this.raw.GET("/v1/webhook-endpoints"))).data;
  createWebhookEndpoint = (url: string, events?: WebhookEvent[]) =>
    unwrap(this.raw.POST("/v1/webhook-endpoints", { body: events ? { url, events } : { url } }));
  deleteWebhookEndpoint = (id: string) => unwrap(this.raw.DELETE("/v1/webhook-endpoints/{id}", { params: { path: { id } } }));
  webhookDeliveries = async (id: string) =>
    (await unwrap(this.raw.GET("/v1/webhook-endpoints/{id}/deliveries", { params: { path: { id } } }))).data;
}

/** Keyless calls: sign-in and the public receipt. */
export const publicApi = {
  async methods(): Promise<{ privy: boolean; stellar: boolean; passkey_wallet?: boolean }> {
    const res = await fetch(`${API_URL}/v1/auth/methods`);
    if (!res.ok) throw new PaylineError(res.status, "internal", `HTTP ${res.status}`);
    return (await res.json()) as { privy: boolean; stellar: boolean; passkey_wallet?: boolean };
  },
  async stellarChallenge(account: string): Promise<{ transaction: string; network_passphrase: string }> {
    const res = await fetch(`${API_URL}/v1/auth/stellar?account=${encodeURIComponent(account)}`);
    if (!res.ok) throw await asError(res);
    return (await res.json()) as { transaction: string; network_passphrase: string };
  },
  async stellarToken(transaction: string): Promise<string> {
    const res = await fetch(`${API_URL}/v1/auth/stellar`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction }),
    });
    if (!res.ok) throw await asError(res);
    return ((await res.json()) as { token: string }).token;
  },
  async agentReceipt(payoutId: string): Promise<Receipt> {
    const res = await fetch(`${API_URL}/v1/x402/payouts/${encodeURIComponent(payoutId)}/receipt`);
    if (!res.ok) throw await asError(res);
    return (await res.json()) as Receipt;
  },
};

async function asError(res: Response): Promise<PaylineError> {
  try {
    const body = (await res.json()) as { code?: string; message?: string };
    return new PaylineError(res.status, (body.code ?? "internal") as PaylineError["code"], body.message ?? `HTTP ${res.status}`);
  } catch {
    return new PaylineError(res.status, "internal", `HTTP ${res.status}`);
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof PaylineError) {
    if (error.code === "network_error") return `Can't reach the PayLine API at ${API_URL}.`;
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
