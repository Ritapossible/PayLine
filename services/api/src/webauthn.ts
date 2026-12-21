// Checks one passkey assertion (navigator.credentials.get) before the API
// deploys a wallet for that passkey: the key signed this server's fresh
// challenge, the authenticator says the person was verified (fingerprint, face
// or PIN), and the client data names one of our sites. Without attestation this
// proves control of the P-256 key only, not that it sits in a device's secure
// hardware: a script can produce such an assertion too.
import { createHash, createPublicKey, verify } from "node:crypto";

export class AssertionError extends Error {
  override readonly name = "AssertionError";
}

export interface Assertion {
  /** 65-byte uncompressed P-256 public key (0x04 || x || y). */
  readonly publicKey: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly clientDataJSON: Uint8Array;
  /** DER, as browsers return it. */
  readonly signature: Uint8Array;
}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest();

/** A P-256 public key from its 65 uncompressed bytes. */
export function p256Key(publicKey: Uint8Array) {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) throw new AssertionError("a passkey public key is 65 bytes starting with 0x04");
  const x = Buffer.from(publicKey.subarray(1, 33)).toString("base64url");
  const y = Buffer.from(publicKey.subarray(33)).toString("base64url");
  try {
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" });
  } catch {
    throw new AssertionError("the passkey public key is not a P-256 point");
  }
}

/**
 * Verifies an assertion over `challenge`. `allowedOrigin` decides which sites
 * the browser may have been on. Throws AssertionError with a plain reason.
 */
export function verifyAssertion(a: Assertion, challenge: Uint8Array, allowedOrigin: (origin: string) => boolean): void {
  let client: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    client = JSON.parse(Buffer.from(a.clientDataJSON).toString("utf8")) as typeof client;
  } catch {
    throw new AssertionError("client data is not JSON");
  }
  if (client.type !== "webauthn.get") throw new AssertionError("this is not a passkey sign-in assertion");
  if (client.challenge !== Buffer.from(challenge).toString("base64url")) throw new AssertionError("the passkey signed a different challenge");
  if (typeof client.origin !== "string" || !allowedOrigin(client.origin)) throw new AssertionError("the passkey was used on a site this API does not serve");

  const auth = a.authenticatorData;
  if (auth.length < 37) throw new AssertionError("authenticator data is too short");
  const rpIdHash = sha256(Buffer.from(new URL(client.origin).hostname));
  if (!rpIdHash.equals(Buffer.from(auth.subarray(0, 32)))) throw new AssertionError("the passkey belongs to another site");
  const flags = auth[32] ?? 0;
  if (!(flags & FLAG_USER_PRESENT)) throw new AssertionError("the passkey did not confirm a person was present");
  if (!(flags & FLAG_USER_VERIFIED)) throw new AssertionError("the passkey did not verify the person (fingerprint, face or PIN)");

  const signed = Buffer.concat([auth, sha256(a.clientDataJSON)]);
  if (!verify("sha256", signed, { key: p256Key(a.publicKey), dsaEncoding: "der" }, a.signature)) {
    throw new AssertionError("the passkey signature does not match its public key");
  }
}
