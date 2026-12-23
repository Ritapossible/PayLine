"use client";

import { isConnected, requestAccess, signTransaction } from "@stellar/freighter-api";
import { StrKey } from "@stellar/stellar-sdk";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export class WalletError extends Error {
  override readonly name = "WalletError";
}

/**
 * The Stellar wallets PayLine signs with. Varial is a browser extension
 * (desktop); Albedo is a web wallet that opens in a popup, so it also works
 * in a phone's browser. Both sign on testnet only.
 */
export type WalletKind = "freighter" | "albedo";

export const WALLET_NAMES: Record<WalletKind, string> = { freighter: "Varial", albedo: "Albedo" };

/** Asks Varial for the account. PayLine only ever talks to Stellar testnet. */
export async function connectFreighter(): Promise<string> {
  const connected = await isConnected();
  if (connected.error || !connected.isConnected) {
    throw new WalletError(
      "Varial (formerly Freighter) isn't installed in this browser. Add the Varial extension and switch it to Testnet, or use Albedo, which works in any browser, including on a phone.",
    );
  }
  const access = await requestAccess();
  if (access.error || !access.address) throw new WalletError(access.error?.message ?? "Varial didn't share an account.");
  return access.address;
}

/** Signs a prepared envelope in Varial. Refuses anything not on testnet. */
export async function signWithFreighter(xdr: string, networkPassphrase: string, address?: string): Promise<string> {
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new WalletError("PayLine signs on Stellar testnet only.");
  const signed = await signTransaction(xdr, address ? { networkPassphrase, address } : { networkPassphrase });
  if (signed.error || !signed.signedTxXdr) throw new WalletError(signed.error?.message ?? "The signature was declined.");
  return signed.signedTxXdr;
}

/** Albedo's library opens its popup; loaded only when someone picks Albedo. */
async function albedo() {
  return (await import("@albedo-link/intent")).default;
}

/** An Albedo refusal (closed popup, declined request) in plain words. */
function albedoError(error: unknown): WalletError {
  const message = (error as { message?: string } | null)?.message ?? String(error);
  return new WalletError(/cancel|reject|closed|denied/i.test(message) ? "The request was declined in Albedo." : `Albedo: ${message}`);
}

/** Asks Albedo for an account. */
export async function connectAlbedo(): Promise<string> {
  try {
    const { pubkey } = await (await albedo()).publicKey({});
    if (!StrKey.isValidEd25519PublicKey(pubkey)) throw new WalletError("Albedo didn't share a Stellar account.");
    return pubkey;
  } catch (error) {
    throw error instanceof WalletError ? error : albedoError(error);
  }
}

/** Signs a prepared envelope in Albedo, on testnet, for that account, without sending it. */
export async function signWithAlbedo(xdr: string, networkPassphrase: string, address?: string): Promise<string> {
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new WalletError("PayLine signs on Stellar testnet only.");
  try {
    const signed = await (await albedo()).tx({ xdr, network: "testnet", submit: false, ...(address ? { pubkey: address } : {}) });
    if (!signed.signed_envelope_xdr) throw new WalletError("Albedo returned no signature.");
    return signed.signed_envelope_xdr;
  } catch (error) {
    throw error instanceof WalletError ? error : albedoError(error);
  }
}

export function connectWallet(kind: WalletKind): Promise<string> {
  return kind === "albedo" ? connectAlbedo() : connectFreighter();
}

export function signWithWallet(kind: WalletKind, xdr: string, networkPassphrase: string, address?: string): Promise<string> {
  return kind === "albedo" ? signWithAlbedo(xdr, networkPassphrase, address) : signWithFreighter(xdr, networkPassphrase, address);
}
