import { Payline, PaylineError } from "@payline/sdk";
import type { PrivateProof, ProofRanges } from "./private-proof";
import { bearerFetch } from "./auth-fetch";
import { signingKeyFromToml } from "./toml";
import type {
  ApiKey,
  Bank,
  DestinationInput,
  Me,
  NewApiKey,
  PasskeyWallet,
  AccountKind,
  EmailInvite,
  ReceivedInvite,
  FaucetClaim,
  FundingIntent,
  SourceChain,
  FaucetState,
  WalletBalance,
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
  PayoutSummary,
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

/** A signed transaction (Varial), or signed authorization entries (a passkey wallet). */
export type SignedTransaction = { envelope: string } | { auth: string[] };

export interface PayoutPage {
  data: Payout[];
  next_cursor: string | null;
}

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
  /** Business or individual; chosen at the first sign-in, changeable in Settings. */
  setAccountKind(kind: AccountKind): Promise<Me>;
  renameOrganization(name: string): Promise<Me>;
  /** Sends Privy's identity token so the API records the email Privy verified. */
  verifyEmail(identityToken: string): Promise<Me>;
  /** Businesses that invited my verified email. */
  myInvites(): Promise<ReceivedInvite[]>;
  emailInvites(): Promise<EmailInvite[]>;
  createEmailInvite(email: string, name: string | null): Promise<EmailInvite>;
  cancelEmailInvite(id: string): Promise<void>;
  /** The on-chain invite for the invitee's own address, for the employer to sign. */
  sendEmailInvite(id: string): Promise<PreparedTransaction>;
  /** Links another sign-in (a Stellar session token or a Privy token) to this account. */
  linkSignInMethod(token: string): Promise<Me>;
  /** Ends this session on the server: the token stops working at once. */
  signOut(): Promise<void>;
  /** Ends every session of this person, on every device, this one included. */
  signOutEverywhere(): Promise<void>;
  treasury(): Promise<Treasury>;
  banks(): Promise<Bank[]>;
  resolveAccount(input: BankAccountInput): Promise<ResolvedAccount>;
  createQuote(input: BankAccountInput & { amount_ngn: string }): Promise<Quote>;
  createPayout(input: { quote_id: string; reference: string }): Promise<Payout>;
  payout(id: string): Promise<Payout>;
  /** One page of payouts, newest first; pass `next_cursor` back as `cursor` for the next page. */
  payouts(page?: { cursor?: string; limit?: number }): Promise<PayoutPage>;
  /** Totals over every payout, counted on the server. */
  payoutSummary(): Promise<PayoutSummary>;
  receipt(payoutId: string): Promise<Receipt>;
  /** A zero-knowledge proof that a paid receipt falls in these ranges, without naming it. */
  privateProof(payoutId: string, ranges: ProofRanges): Promise<PrivateProof>;
  payees(): Promise<Payee[]>;
  invitePayee(input: { owner: string; kind: "human" | "agent"; agent?: string }): Promise<PreparedTransaction>;
  /** Takes a payee off this business's payroll: for the business to sign. */
  removePayee(payeeId: number): Promise<PreparedTransaction>;
  /** Invites a removed payee back; they choose their destination again. For the business to sign. */
  reinvitePayee(payeeId: number): Promise<PreparedTransaction>;
  registerBankAccount(input: BankAccountInput): Promise<RegisteredBankAccount>;
  acceptInvite(payeeId: number, destination: DestinationInput): Promise<PreparedTransaction>;
  setDestination(payeeId: number, destination: DestinationInput): Promise<PreparedTransaction>;
  payrollRuns(): Promise<PayrollRun[]>;
  previewPayroll(lines: PayrollLineInput[]): Promise<PayrollRun>;
  payrollRun(id: string): Promise<PayrollRun>;
  submitTransaction(id: string, signed: SignedTransaction): Promise<PreparedTransaction>;
  /** A prepared transaction as it stands now: used to follow one Stellar hasn't confirmed yet. */
  transaction(id: string): Promise<PreparedTransaction>;
  /** A one-time challenge the new passkey signs, proving it works before a wallet is made for it. */
  passkeyChallenge(): Promise<string>;
  /** Makes the signed-in person's passkey wallet on testnet and links it to their account. */
  createPasskeyWallet(input: PasskeyWalletInput): Promise<PasskeyWallet>;
  passkeyWallet(): Promise<PasskeyWallet>;
  /** A payroll rule for the current registry, for a wallet made for an earlier one; the passkey signs it. */
  connectWalletRegistry(): Promise<PreparedTransaction>;
  /** What each of the signed-in person's wallets holds on testnet. */
  balances(): Promise<WalletBalance[]>;
  /** The test USDC faucet for passkey wallets; null when this server doesn't run one. */
  faucet(): Promise<FaucetState | null>;
  /** Starts moving USDC in from another chain over Circle CCTP; the server picks where it lands. */
  createFunding(input: { sourceChain: SourceChain; amountUsdc: string; reference: string }): Promise<FundingIntent>;
  funding(id: string): Promise<FundingIntent>;
  /** Tries the Stellar mint again for a transfer whose mint was refused (the account couldn't hold USDC yet). */
  retryFunding(id: string): Promise<FundingIntent>;
  fundings(): Promise<FundingIntent[]>;
  /** Links the source-chain burn transaction to the intent. */
  linkFundingBurn(id: string, txHash: string): Promise<FundingIntent>;
  /** Sends test USDC to the signed-in person's own passkey wallet. */
  claimFaucet(): Promise<FaucetClaim>;
  /** Prepares a new daily limit for the wallet, for its passkey to sign. */
  setPasskeyWalletLimit(dailyLimitUsdc: string): Promise<PreparedTransaction>;
  /** A transfer from the passkey wallet that funds this payout, for the passkey to approve. */
  fundPayout(id: string): Promise<PreparedTransaction>;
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

const RAW_API_URL = process.env["NEXT_PUBLIC_PAYLINE_API_URL"]?.trim() ?? "";

/** True in development builds, where the local API (`pnpm api`) is the default. */
export const DEV_BUILD = process.env.NODE_ENV !== "production";

/**
 * Whether this build knows where the live API is. A production build with no
 * NEXT_PUBLIC_PAYLINE_API_URL has no back end to talk to: it offers sample
 * data only, instead of pointing visitors' browsers at localhost.
 */
export const API_CONFIGURED = RAW_API_URL !== "" || DEV_BUILD;

export const API_URL = (RAW_API_URL || "http://localhost:8788").replace(/\/+$/, "");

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
  setAccountKind = (kind: AccountKind) => unwrap(this.raw.PUT("/v1/organization/kind", { body: { kind } }));
  renameOrganization = (name: string) => unwrap(this.raw.PATCH("/v1/organization", { body: { name } }));
  verifyEmail = (identityToken: string) => unwrap(this.raw.POST("/v1/me/email", { body: { identity_token: identityToken } }));
  myInvites = async () => (await unwrap(this.raw.GET("/v1/me/invites"))).data;
  emailInvites = async () => (await unwrap(this.raw.GET("/v1/email-invites"))).data;
  createEmailInvite = (email: string, name: string | null) => unwrap(this.raw.POST("/v1/email-invites", { body: name ? { email, name } : { email } }));
  cancelEmailInvite = async (id: string) => void (await unwrap(this.raw.DELETE("/v1/email-invites/{id}", { params: { path: { id } } })));
  sendEmailInvite = (id: string) => unwrap(this.raw.POST("/v1/email-invites/{id}/send", { params: { path: { id } } }));
  linkSignInMethod = (token: string) => unwrap(this.raw.POST("/v1/me/sign-in-methods", { body: { token } }));
  signOut = async () => void (await unwrap(this.raw.POST("/v1/me/sign-out", {})));
  signOutEverywhere = async () => void (await unwrap(this.raw.POST("/v1/me/sign-out-everywhere", {})));
  treasury = () => unwrap(this.raw.GET("/v1/treasury"));
  banks = () => this.client.banks.list();
  resolveAccount = (input: BankAccountInput) => this.client.bankAccounts.resolve(input);
  createQuote = (input: BankAccountInput & { amount_ngn: string }) => this.client.quotes.create(input);
  createPayout = (input: { quote_id: string; reference: string }) => this.client.payouts.create(input);
  payout = (id: string) => this.client.payouts.get(id);
  payouts = async (page: { cursor?: string; limit?: number } = {}): Promise<PayoutPage> => {
    const answer = await this.client.payouts.list({ limit: page.limit ?? 50, ...(page.cursor ? { cursor: page.cursor } : {}) });
    return { data: answer.data, next_cursor: answer.next_cursor ?? null };
  };
  receipt = (payoutId: string) => this.client.receipts.get(payoutId);
  privateProof = async (payoutId: string, ranges: ProofRanges) =>
    (await unwrap(this.raw.GET("/v1/receipts/{id}/private-proof", { params: { path: { id: payoutId }, query: { ...ranges } } }))) as unknown as PrivateProof;
  payees = async () => (await unwrap(this.raw.GET("/v1/payees"))).data;
  invitePayee = (input: { owner: string; kind: "human" | "agent"; agent?: string }) => unwrap(this.raw.POST("/v1/payees", { body: input }));
  removePayee = (payeeId: number) => unwrap(this.raw.POST("/v1/payees/{id}/remove", { params: { path: { id: String(payeeId) } } }));
  reinvitePayee = (payeeId: number) => unwrap(this.raw.POST("/v1/payees/{id}/reinvite", { params: { path: { id: String(payeeId) } } }));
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
  transaction = (id: string) => unwrap(this.raw.GET("/v1/transactions/{id}", { params: { path: { id } } }));
  passkeyChallenge = async () => (await unwrap(this.raw.POST("/v1/passkey-wallet/challenge"))).challenge;
  createPasskeyWallet = (input: PasskeyWalletInput) => unwrap(this.raw.POST("/v1/passkey-wallet", { body: input }));
  passkeyWallet = () => unwrap(this.raw.GET("/v1/passkey-wallet"));
  balances = async (): Promise<WalletBalance[]> => (await unwrap(this.raw.GET("/v1/me/balances"))).wallets;
  faucet = async (): Promise<FaucetState | null> => {
    try {
      return await unwrap(this.raw.GET("/v1/me/faucet"));
    } catch (error) {
      // A server without FAUCET_SECRET has no faucet route.
      if (error instanceof PaylineError && error.status === 404) return null;
      throw error;
    }
  };
  claimFaucet = () => unwrap(this.raw.POST("/v1/me/faucet", {}));
  createFunding = (input: { sourceChain: SourceChain; amountUsdc: string; reference: string }) =>
    unwrap(this.raw.POST("/v1/funding/cctp", { body: { source_chain: input.sourceChain, amount_usdc: input.amountUsdc, reference: input.reference } }));
  funding = (id: string) => unwrap(this.raw.GET("/v1/funding/cctp/{id}", { params: { path: { id } } }));
  fundings = async () => (await unwrap(this.raw.GET("/v1/funding/cctp"))).data;
  retryFunding = (id: string) => unwrap(this.raw.POST("/v1/funding/cctp/{id}/retry", { params: { path: { id } } }));
  linkFundingBurn = (id: string, txHash: string) => unwrap(this.raw.POST("/v1/funding/cctp/{id}/burn", { params: { path: { id } }, body: { tx_hash: txHash } }));
  connectWalletRegistry = () => unwrap(this.raw.POST("/v1/passkey-wallet/registry", {}));
  setPasskeyWalletLimit = (dailyLimitUsdc: string) => unwrap(this.raw.PUT("/v1/passkey-wallet/limit", { body: { daily_limit_usdc: dailyLimitUsdc } }));
  fundPayout = (id: string) => unwrap(this.raw.POST("/v1/payouts/{id}/fund", { params: { path: { id } } }));
  payoutSummary = () => unwrap(this.raw.GET("/v1/payouts/summary"));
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
  /** The key that signs the API's SEP-10 challenges, from its stellar.toml. */
  async stellarSigningKey(): Promise<string> {
    const res = await fetch(`${API_URL}/.well-known/stellar.toml`);
    if (!res.ok) throw new PaylineError(res.status, "internal", `The API's stellar.toml answered HTTP ${res.status}`);
    const key = signingKeyFromToml(await res.text());
    if (!key) throw new PaylineError(res.status, "internal", "The API's stellar.toml has no SIGNING_KEY, so sign-in can't be checked.");
    return key;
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
  /**
   * The public receipt of any payout, by its unguessable id: no sign-in.
   * Older APIs only have the x402 route, so a 404 falls back to it; the
   * answer says which route gave it.
   */
  async receipt(payoutId: string): Promise<{ receipt: Receipt; via: "public" | "x402" }> {
    const res = await fetch(`${API_URL}/v1/public/receipts/${encodeURIComponent(payoutId)}`);
    if (res.ok) return { receipt: (await res.json()) as Receipt, via: "public" };
    const first = await asError(res);
    if (res.status !== 404) throw first;
    try {
      return { receipt: await publicApi.agentReceipt(payoutId), via: "x402" };
    } catch {
      throw first;
    }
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
    if (error.code === "network_error") return DEV_BUILD ? `Can't reach the PayLine API at ${API_URL}.` : "Can't reach PayLine's servers right now. Check your connection and try again.";
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The API refused because this account isn't allowed (for example, not the registry's employer). */
export function isForbidden(error: unknown): boolean {
  if (error instanceof PaylineError) return error.code === "forbidden" || error.status === 403;
  // Sample mode's refusals carry the same code without the SDK's class.
  return error instanceof Error && (error as { code?: unknown }).code === "forbidden";
}

/** The session is no longer valid: an expired or revoked token. */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof PaylineError && (error.status === 401 || error.code === "unauthorized" || error.code === "invalid_key");
}

/** Every payout, page by page, up to `max` (the API serves at most 100 a page). */
export async function allPayouts(source: DataSource, max = 5_000): Promise<{ data: Payout[]; complete: boolean }> {
  const data: Payout[] = [];
  let cursor: string | undefined;
  do {
    const page = await source.payouts({ limit: 100, ...(cursor ? { cursor } : {}) });
    data.push(...page.data);
    cursor = page.next_cursor ?? undefined;
  } while (cursor && data.length < max);
  return { data, complete: !cursor };
}
