import type { components } from "@payline/sdk";

type Schemas = components["schemas"];
type Responses = components["responses"];

export type Bank = Schemas["Bank"];
export type Quote = Schemas["Quote"];
export type Payout = Schemas["Payout"];
export type PayoutStatus = Schemas["PayoutStatus"];
export type Receipt = Schemas["Receipt"];
export type Payee = Schemas["Payee"];
export type PayrollRun = Schemas["PayrollRun"];
export type PayrollLeg = PayrollRun["legs"][number];
export type PayrollLegStatus = Schemas["PayrollLegStatus"];
export type Payslip = Schemas["Payslip"];
export type PayslipDetail = Payslip & { on_chain: Schemas["PayslipProof"] };
export type Treasury = Schemas["Treasury"];
export type ApiKey = Schemas["ApiKey"];
export type NewApiKey = ApiKey & { secret: string };
export type WebhookEndpoint = Schemas["WebhookEndpoint"];
export type NewWebhookEndpoint = WebhookEndpoint & { secret: string };
export type WebhookDelivery = Schemas["WebhookDelivery"];
export type WebhookEvent = Schemas["WebhookEvent"];
export type PreparedTransaction = Schemas["PreparedTransaction"];
export type RegisteredBankAccount = Schemas["RegisteredBankAccount"];
export type DestinationInput = Schemas["DestinationInput"];
export type Me = Schemas["Me"];
export type PasskeyWallet = Schemas["PasskeyWallet"];
/** USDC moving in from Base or Ethereum over Circle CCTP. */
export type FundingIntent = Schemas["FundingIntent"];
export type AccountKind = "business" | "individual";
export type EmailInvite = Schemas["EmailInvite"];
export type InviteState = Schemas["InviteState"];
export interface ReceivedInvite {
  id: string;
  organization: string;
  state: InviteState;
  created_at: string;
}
export type SourceChain = FundingIntent["source_chain"];
/** What one of the signed-in person's wallets holds on testnet; null when it can't hold that asset yet. */
/** The in-app test USDC faucet for passkey wallets (testnet only). */
export interface FaucetState {
  wallet: string | null;
  amount_usdc: string;
  next_claim_at: string | null;
  available: boolean;
}

export interface FaucetClaim {
  wallet: string;
  amount_usdc: string;
  tx_hash: string;
  tx_url: string;
  next_claim_at: string;
}

export interface WalletBalance {
  address: string;
  kind: "stellar_account" | "passkey_wallet";
  usdc: string | null;
  xlm: string | null;
  url: string;
}
export type ResolvedAccount = Responses["ResolvedAccount"]["content"]["application/json"];

export const SETTLEMENT_LABEL = "Live Stellar Testnet settlement · sandbox bank payout";
/** Nomba's public sandbox makes up a name for every lookup; it never asks the real bank. */
export const SANDBOX_NAME_NOTE = "Sandbox names are made up on every lookup, so this won't match the real owner. No real bank was asked and no real naira moves.";

/** GET /v1/payouts/summary: totals over every payout of the organization. */
export interface PayoutSummary {
  paid: { count: number; amount_ngn: string };
}
