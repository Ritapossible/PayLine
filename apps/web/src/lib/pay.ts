"use client";

import { Asset, Horizon, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { signWithWallet, TESTNET_PASSPHRASE, WALLET_NAMES, WalletError, type WalletKind } from "./wallet";

/** Stellar testnet's public Horizon. PayLine never points at mainnet. */
export const TESTNET_HORIZON = "https://horizon-testnet.stellar.org";
/** Circle's testnet USDC, the only asset a payout takes. */
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/** A plain message for the ways Horizon refuses a payment. */
export function paymentRefusal(codes: { transaction?: string; operations?: string[] } | undefined): string {
  const op = codes?.operations?.find((c) => c !== "op_success");
  if (op === "op_underfunded") return "Your account doesn't hold enough USDC for this payout. Add USDC, then try again.";
  if (op === "op_src_no_trust") return "Your account can't hold USDC yet. Add the USDC trustline in your wallet, then try again.";
  if (codes?.transaction === "tx_insufficient_balance") return "Your account doesn't hold enough XLM for the network fee.";
  if (codes?.transaction === "tx_bad_seq") return "Your account sent another transaction at the same moment. Try again.";
  return `Stellar refused the payment (${op ?? codes?.transaction ?? "unknown reason"}). Nothing was sent.`;
}

/**
 * Pays a payout's deposit address from a Stellar account: one USDC payment of
 * exactly `amount`, to the muxed address that names this payout alone, signed
 * in the person's wallet and sent to Stellar testnet. Returns the transaction hash.
 * The anchor sees it within seconds and funds the payout.
 */
export async function payFromWallet(input: {
  from: string;
  depositAddress: string;
  amount: string;
  wallet?: WalletKind;
  networkPassphrase?: string;
}): Promise<string> {
  const wallet = input.wallet ?? "freighter";
  const passphrase = input.networkPassphrase ?? TESTNET_PASSPHRASE;
  if (passphrase !== TESTNET_PASSPHRASE) throw new WalletError("PayLine pays on Stellar testnet only.");
  if (!StrKey.isValidEd25519PublicKey(input.from)) throw new WalletError(`Pay from a Stellar account (G…) in ${WALLET_NAMES[wallet]}.`);
  if (!StrKey.isValidMed25519PublicKey(input.depositAddress)) throw new WalletError("This payout has no deposit address to pay.");
  const horizon = new Horizon.Server(TESTNET_HORIZON);
  const account = await horizon.loadAccount(input.from).catch(() => {
    throw new WalletError("Your account isn't on Stellar testnet yet. Fund it with test XLM first.");
  });
  const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: passphrase })
    .addOperation(Operation.payment({ destination: input.depositAddress, asset: new Asset("USDC", TESTNET_USDC_ISSUER), amount: input.amount }))
    .setTimeout(120)
    .build();
  const signed = await signWithWallet(wallet, tx.toXDR(), passphrase, input.from);
  try {
    const sent = await horizon.submitTransaction(TransactionBuilder.fromXDR(signed, passphrase));
    return sent.hash;
  } catch (error) {
    const codes = (error as { response?: { data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } }).response?.data?.extras?.result_codes;
    throw new WalletError(paymentRefusal(codes));
  }
}

/** Stellar's testnet friendbot: free test XLM for a new account. Testnet only. */
export const TESTNET_FRIENDBOT = "https://friendbot.stellar.org";

export interface AccountReadiness {
  /** The account is on testnet (it has been funded with XLM). */
  readonly exists: boolean;
  /** It can hold Circle's testnet USDC. */
  readonly usdcTrustline: boolean;
}

/** Whether a Stellar account (G…) is on testnet and can hold USDC. */
export async function accountReadiness(address: string, horizonUrl = TESTNET_HORIZON): Promise<AccountReadiness> {
  const res = await fetch(`${horizonUrl}/accounts/${address}`);
  if (res.status === 404) return { exists: false, usdcTrustline: false };
  if (!res.ok) throw new Error(`Stellar testnet didn't answer (${res.status}). Try again in a moment.`);
  const body = (await res.json()) as { balances?: { asset_code?: string; asset_issuer?: string }[] };
  const usdcTrustline = (body.balances ?? []).some((b) => b.asset_code === "USDC" && b.asset_issuer === TESTNET_USDC_ISSUER);
  return { exists: true, usdcTrustline };
}

/** Asks friendbot for test XLM. An account friendbot already funded counts as done. */
export async function fundWithFriendbot(address: string, friendbotUrl = TESTNET_FRIENDBOT): Promise<void> {
  if (!StrKey.isValidEd25519PublicKey(address)) throw new WalletError("Friendbot funds Stellar accounts (G…) only.");
  const res = await fetch(`${friendbotUrl}/?addr=${encodeURIComponent(address)}`);
  if (res.ok) return;
  const text = await res.text().catch(() => "");
  if (res.status === 400 && /already funded|createAccountAlreadyExist/i.test(text)) return;
  throw new WalletError(`Friendbot couldn't fund the account right now (${res.status}). Try again in a minute.`);
}

/**
 * Adds the USDC trustline so the account can hold Circle's testnet USDC: one change-trust
 * operation, signed in the person's wallet and sent to Stellar testnet. Returns the hash.
 */
export async function addUsdcTrustline(input: { from: string; wallet?: WalletKind }): Promise<string> {
  const wallet = input.wallet ?? "freighter";
  if (!StrKey.isValidEd25519PublicKey(input.from)) throw new WalletError(`Add the trustline from a Stellar account (G…) in ${WALLET_NAMES[wallet]}.`);
  const horizon = new Horizon.Server(TESTNET_HORIZON);
  const account = await horizon.loadAccount(input.from).catch(() => {
    throw new WalletError("Your account isn't on Stellar testnet yet. Get test XLM first.");
  });
  const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", TESTNET_USDC_ISSUER) }))
    .setTimeout(120)
    .build();
  const signed = await signWithWallet(wallet, tx.toXDR(), TESTNET_PASSPHRASE, input.from);
  try {
    return (await horizon.submitTransaction(TransactionBuilder.fromXDR(signed, TESTNET_PASSPHRASE))).hash;
  } catch (error) {
    const codes = (error as { response?: { data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } }).response?.data?.extras?.result_codes;
    if (codes?.transaction === "tx_insufficient_balance" || codes?.operations?.includes("op_low_reserve")) {
      throw new WalletError("Your account needs a little more XLM for the trustline. Get test XLM, then try again.");
    }
    throw new WalletError(`Stellar refused the trustline (${codes?.operations?.find((c) => c !== "op_success") ?? codes?.transaction ?? "unknown reason"}).`);
  }
}
