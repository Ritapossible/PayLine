"use client";

import { Buffer } from "buffer";
import { Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  addressAuth,
  p256PublicKeyFromSpki,
  passkeyKeyData,
  passkeySigner,
  signTreasuryEntry,
  type PasskeyAssertion,
  type TreasuryRules,
} from "@payline/stellar/treasury-account";
import { TESTNET_PASSPHRASE, WalletError } from "./wallet";

/**
 * Passkey wallets for people who signed in with email or Google. The passkey
 * lives on their device (fingerprint, face or screen lock) and is the only
 * owner of a Stellar smart wallet. PayLine never sees a private key: the
 * browser hands back a public key when the passkey is made, and a signature
 * each time it approves something.
 */

/** base64url with no padding, the form the API takes. */
export function toB64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return new Uint8Array(Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64"));
}

/** Copies into a plain ArrayBuffer, which WebAuthn's typings ask for. */
function buffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.length);
  new Uint8Array(out).set(bytes);
  return out;
}

/** True when this browser can make and use passkeys at all. */
export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && Boolean(navigator.credentials);
}

function passkeyError(error: unknown): WalletError {
  if (error instanceof WalletError) return error;
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError") return new WalletError("The passkey request was cancelled or timed out. Try again when you're ready.");
  if (name === "InvalidStateError") return new WalletError("This device already has a PayLine passkey for this account.");
  if (name === "SecurityError") return new WalletError("Passkeys only work on PayLine's own site over https.");
  return new WalletError(error instanceof Error ? error.message : "The passkey didn't respond.");
}

export interface NewPasskey {
  readonly credentialId: Uint8Array;
  /** The uncompressed P-256 public key: 65 bytes starting with 0x04. */
  readonly publicKey: Uint8Array;
}

/** Makes a new passkey on this device. Only ES256 (P-256), which the wallet's verifier checks. */
export async function createPasskey(label: string): Promise<NewPasskey> {
  if (!passkeysSupported()) throw new WalletError("This browser can't make passkeys. Try a recent Chrome, Safari, Edge or Firefox.");
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        rp: { name: "PayLine", id: window.location.hostname },
        user: { id: buffer(crypto.getRandomValues(new Uint8Array(16))), name: label, displayName: label },
        challenge: buffer(crypto.getRandomValues(new Uint8Array(32))),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        attestation: "none",
        timeout: 120_000,
      },
    });
  } catch (error) {
    throw passkeyError(error);
  }
  if (!(credential instanceof PublicKeyCredential)) throw new WalletError("The browser didn't return a passkey.");
  const response = credential.response as AuthenticatorAttestationResponse;
  if (typeof response.getPublicKey !== "function" || typeof response.getPublicKeyAlgorithm !== "function") {
    throw new WalletError("This browser doesn't share the passkey's public key. Try a recent Chrome, Safari, Edge or Firefox.");
  }
  if (response.getPublicKeyAlgorithm() !== -7) throw new WalletError("The passkey isn't a P-256 key, which the wallet needs.");
  const spki = response.getPublicKey();
  if (!spki) throw new WalletError("This browser doesn't share the passkey's public key.");
  return { credentialId: new Uint8Array(credential.rawId), publicKey: p256PublicKeyFromSpki(new Uint8Array(spki)) };
}

/** Asks the passkey to sign `challenge`, with user verification. */
export async function getAssertion(credentialId: Uint8Array, challenge: Uint8Array): Promise<PasskeyAssertion> {
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({
      publicKey: {
        challenge: buffer(challenge),
        rpId: window.location.hostname,
        allowCredentials: [{ type: "public-key", id: buffer(credentialId) }],
        userVerification: "required",
        timeout: 120_000,
      },
    });
  } catch (error) {
    throw passkeyError(error);
  }
  if (!(credential instanceof PublicKeyCredential)) throw new WalletError("The passkey didn't sign.");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    signature: new Uint8Array(response.signature),
    authenticatorData: new Uint8Array(response.authenticatorData),
    clientDataJSON: new Uint8Array(response.clientDataJSON),
  };
}

/** What the API says about the signed-in person's wallet (GET /v1/passkey-wallet). */
export interface PasskeyWalletInfo {
  contract_id: string;
  credential_id: string;
  public_key: string;
  webauthn_verifier: string;
  rules: { account: string; registry: string; usdc: string; admin_rule: number; payroll_rule: number; usdc_rule: number };
}

function hexBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

/**
 * Signs every authorization entry in a prepared transaction that belongs to
 * the wallet, one passkey prompt each, and returns them in order as base64
 * XDR. The fee and the transaction itself are PayLine's relayer's; the
 * passkey signs only what the wallet authorizes.
 */
export async function signAuthEntries(preparedXdr: string, networkPassphrase: string, wallet: PasskeyWalletInfo): Promise<string[]> {
  if (networkPassphrase !== TESTNET_PASSPHRASE) throw new WalletError("PayLine signs on Stellar testnet only.");
  const tx = TransactionBuilder.fromXDR(preparedXdr, networkPassphrase);
  if ("innerTransaction" in tx) throw new WalletError("PayLine never asks a passkey to sign a fee-bump transaction.");
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction") throw new WalletError("This isn't a contract call PayLine prepared.");
  const entries = (op as Operation.InvokeHostFunction).auth ?? [];
  if (entries.length === 0) throw new WalletError("There is nothing for the passkey to sign.");

  const rules: TreasuryRules = {
    account: wallet.rules.account,
    registry: wallet.rules.registry,
    usdc: wallet.rules.usdc,
    adminRule: wallet.rules.admin_rule,
    payrollRule: wallet.rules.payroll_rule,
    usdcRule: wallet.rules.usdc_rule,
  };
  const credentialId = fromB64url(wallet.credential_id);
  const signer = passkeySigner(wallet.webauthn_verifier, passkeyKeyData(hexBytes(wallet.public_key), credentialId), (challenge) =>
    getAssertion(credentialId, challenge),
  );

  const signed: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of entries) {
    // V1 or protocol 30's V2 address credentials (testnet's RPC returns V2); signTreasuryEntry keeps the form.
    const auth = addressAuth(entry);
    if (!auth) {
      signed.push(entry);
      continue;
    }
    const validUntilLedger = auth.credentials.signatureExpirationLedger;
    signed.push(await signTreasuryEntry(entry, { networkPassphrase, validUntilLedger, rules, signer }));
  }
  return signed.map((e) => e.toXDR("base64"));
}
