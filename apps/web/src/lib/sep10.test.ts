import { describe, expect, it } from "vitest";
import { Account, Asset, Keypair, Operation, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { ChallengeError, checkChallenge } from "./sep10";
import { signingKeyFromToml } from "./toml";
import { TESTNET_PASSPHRASE } from "./wallet";

const server = Keypair.random();
const person = Keypair.random();
const HOST = "api.payline.test";

function challenge(signer = server, account = person.publicKey(), host = HOST): string {
  return WebAuth.buildChallengeTx(signer, account, host, 300, TESTNET_PASSPHRASE, host);
}

const expected = { serverKey: server.publicKey(), account: person.publicKey(), homeDomain: HOST, networkPassphrase: TESTNET_PASSPHRASE };

describe("checkChallenge", () => {
  it("accepts a real SEP-10 challenge from the API", () => {
    expect(() => checkChallenge(challenge(), expected)).not.toThrow();
  });

  it("refuses a payment dressed up as a challenge", () => {
    const tx = new TransactionBuilder(new Account(person.publicKey(), "41"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
      .addOperation(Operation.payment({ destination: server.publicKey(), asset: Asset.native(), amount: "1000" }))
      .setTimeout(300)
      .build();
    tx.sign(server);
    expect(() => checkChallenge(tx.toXDR(), expected)).toThrow(ChallengeError);
  });

  it("refuses a challenge signed by another key, for another host, account or network", () => {
    expect(() => checkChallenge(challenge(Keypair.random()), expected)).toThrow(ChallengeError);
    expect(() => checkChallenge(challenge(server, person.publicKey(), "evil.example"), expected)).toThrow(ChallengeError);
    expect(() => checkChallenge(challenge(server, Keypair.random().publicKey()), expected)).toThrow(ChallengeError);
    expect(() => checkChallenge(challenge(), { ...expected, networkPassphrase: "Public Global Stellar Network ; September 2015" })).toThrow(ChallengeError);
  });
});

describe("signingKeyFromToml", () => {
  it("reads SIGNING_KEY and nothing else", () => {
    const key = server.publicKey();
    expect(signingKeyFromToml(`NETWORK_PASSPHRASE="${TESTNET_PASSPHRASE}"\nSIGNING_KEY="${key}"\n`)).toBe(key);
    expect(signingKeyFromToml(`NOT_SIGNING_KEY="${key}"`)).toBeNull();
    expect(signingKeyFromToml("")).toBeNull();
  });
});
