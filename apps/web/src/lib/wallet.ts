"use client";

import { isConnected, requestAccess, signTransaction } from "@stellar/freighter-api";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export class WalletError extends Error {
  override readonly name = "WalletError";
}

/** Asks Freighter for the account. PayLine only ever talks to Stellar testnet. */
export async function connectFreighter(): Promise<string> {
  const connected = await isConnected();
  if (connected.error || !connected.isConnected) {
    throw new WalletError("Freighter isn't installed in this browser. Add the Freighter extension, switch it to Testnet, then try again.");
  }
  const access = await requestAccess();
  if (access.error || !access.address) throw new WalletError(access.error?.message ?? "Freighter didn't share an account.");
  return access.address;
}

/** Signs a prepared envelope in Freighter. Refuses anything not on testnet. */
export async function signWithFreighter(xdr: string, networkPassphrase: string, address?: string): Promise<string> {
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new WalletError("PayLine signs on Stellar testnet only.");
  const signed = await signTransaction(xdr, address ? { networkPassphrase, address } : { networkPassphrase });
  if (signed.error || !signed.signedTxXdr) throw new WalletError(signed.error?.message ?? "The signature was declined.");
  return signed.signedTxXdr;
}
