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
