// Soroban authorization entries with address credentials, in either form the
// network uses. Protocol 30 (CAP-71) added ADDRESS_V2 credentials: the same
// fields, but the signed payload also binds the authorizing address
// (`HashIdPreimage` ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS). Testnet's
// RPC returns V2 entries from simulation, so every signer has to read, hash and
// rebuild both forms, and keep the form it was given.
//
// Browser-safe: imports only the Stellar SDK and the buffer polyfill.
import { Buffer } from "buffer";
import { Address, hash, xdr } from "@stellar/stellar-sdk";

/** Which address-credentials arm an entry uses. */
export type AddressCredentialsVersion = "v1" | "v2";

export interface AddressAuth {
  readonly version: AddressCredentialsVersion;
  readonly credentials: xdr.SorobanAddressCredentials;
}

/**
 * The address credentials of an entry, or null for source-account credentials.
 * Credentials with delegates (also CAP-71) are refused: Payline never builds
 * them, so receiving one means something else built the entry.
 */
export function addressAuth(entry: xdr.SorobanAuthorizationEntry): AddressAuth | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsSourceAccount":
      return null;
    case "sorobanCredentialsAddress":
      return { version: "v1", credentials: c.address };
    case "sorobanCredentialsAddressV2":
      return { version: "v2", credentials: c.addressV2 };
    default:
      throw new Error(`unsupported authorization credentials: ${c.type}`);
  }
}

/** The address an entry authorizes for (G... or C...), or null for source-account credentials. */
export function authEntryAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const a = addressAuth(entry);
  return a ? Address.fromScAddress(a.credentials.address).toString() : null;
}

/**
 * The 32 bytes the host passes to `__check_auth` (and an account key signs)
 * for this entry, valid until `validUntilLedger`.
 */
export function authEntrySignaturePayload(
  entry: xdr.SorobanAuthorizationEntry,
  networkPassphrase: string,
  validUntilLedger: number,
): Uint8Array {
  const a = addressAuth(entry);
  if (!a) throw new Error("only address credentials carry a signature payload");
  const networkId = hash(Buffer.from(networkPassphrase));
  const preimage =
    a.version === "v1"
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId,
            nonce: a.credentials.nonce,
            signatureExpirationLedger: validUntilLedger,
            invocation: entry.rootInvocation,
          }),
        )
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
            networkId,
            nonce: a.credentials.nonce,
            signatureExpirationLedger: validUntilLedger,
            address: a.credentials.address,
            invocation: entry.rootInvocation,
          }),
        );
  return new Uint8Array(hash(Buffer.from(preimage.toXDR())));
}

/**
 * The entry with a new expiry and/or signature, in the same credentials form.
 * XDR values are read-only in stellar-sdk 17, so this builds a new entry.
 */
export function withAuthSignature(
  entry: xdr.SorobanAuthorizationEntry,
  change: { readonly signatureExpirationLedger?: number; readonly signature?: xdr.ScVal },
): xdr.SorobanAuthorizationEntry {
  const a = addressAuth(entry);
  if (!a) throw new Error("only address credentials carry a signature");
  const credentials = new xdr.SorobanAddressCredentials({
    address: a.credentials.address,
    nonce: a.credentials.nonce,
    signatureExpirationLedger: change.signatureExpirationLedger ?? a.credentials.signatureExpirationLedger,
    signature: change.signature ?? a.credentials.signature,
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      a.version === "v1"
        ? xdr.SorobanCredentials.sorobanCredentialsAddress(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials),
    rootInvocation: entry.rootInvocation,
  });
}
