import { StrKey, WebAuth } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE } from "./wallet";

/**
 * Checks a SEP-10 sign-in challenge before the wallet signs it. A challenge
 * is safe to sign only when it is exactly what SEP-10 describes: sequence 0
 * (so it can never be submitted), only manage_data operations, the first one
 * for this account, signed by the API's published SIGNING_KEY, for the API's
 * own host, on testnet. Anything else (a payment, a trustline, another host)
 * is refused, so a wrong or compromised API URL can't get a real transaction
 * signed in the person's wallet.
 */
export function checkChallenge(
  transaction: string,
  expected: { serverKey: string; account: string; homeDomain: string; networkPassphrase: string },
): void {
  if (expected.networkPassphrase !== TESTNET_PASSPHRASE) throw new ChallengeError("The sign-in challenge isn't for Stellar testnet.");
  if (!StrKey.isValidEd25519PublicKey(expected.serverKey)) throw new ChallengeError("The PayLine API published no valid signing key.");
  let read: ReturnType<typeof WebAuth.readChallengeTx>;
  try {
    read = WebAuth.readChallengeTx(transaction, expected.serverKey, expected.networkPassphrase, expected.homeDomain, expected.homeDomain);
  } catch (error) {
    throw new ChallengeError(`The sign-in challenge isn't a valid SEP-10 challenge, so it wasn't signed (${error instanceof Error ? error.message : String(error)}).`);
  }
  if (read.clientAccountID !== expected.account) throw new ChallengeError("The sign-in challenge is for another account, so it wasn't signed.");
  if (read.tx.operations.some((op) => op.type !== "manageData")) throw new ChallengeError("The sign-in challenge holds more than sign-in data, so it wasn't signed.");
}

export class ChallengeError extends Error {
  override readonly name = "ChallengeError";
}
