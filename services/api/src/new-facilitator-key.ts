// Makes the key for PayLine's own x402 facilitator on the server that will use it,
// (as root, because the secrets files are readable by root only), so the secret is never copied anywhere: it is written straight into the API's
// env file, the account is funded with free testnet XLM by friendbot, and only
// the public key is printed. Safe to run again: an existing key is kept.
//
//   docker compose run --rm --user root -v ./secrets:/secrets api \
//     node --import tsx services/api/src/new-facilitator-key.ts /secrets/api.env
import { appendFileSync, readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";

const NAME = "X402_FACILITATOR_SECRET";
const file = process.argv[2];
if (!file) {
  console.error("usage: new-facilitator-key.ts <path to api.env>");
  process.exit(2);
}

const text = readFileSync(file, "utf8");
const existing = new RegExp(`^${NAME}=(S[A-Z2-7]{55})\\s*$`, "m").exec(text)?.[1];
const key = existing ? Keypair.fromSecret(existing) : Keypair.random();
if (!existing) {
  appendFileSync(file, `${text.endsWith("\n") || text === "" ? "" : "\n"}# PayLine's own x402 facilitator (testnet, XLM only): pays each agent payment's network fee\n${NAME}=${key.secret()}\n`, {
    mode: 0o600,
  });
}

const funded = await fetch(`https://friendbot.stellar.org/?addr=${key.publicKey()}`);
// friendbot answers 400 for an account it has already funded; that is fine.
const note = funded.ok ? "funded with testnet XLM by friendbot" : funded.status === 400 ? "already funded" : `friendbot answered ${funded.status}; fund it before restarting the API`;
console.log(`${existing ? "kept" : "added"} ${NAME} in ${file}`);
console.log(`facilitator account ${key.publicKey()}: ${note}`);
console.log("restart the API to use it: docker compose up -d api");
