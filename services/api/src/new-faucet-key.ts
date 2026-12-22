// Makes the key for the in-app test USDC faucet on the server that will use it
// (as root, because the secrets files are readable by root only), so the secret
// is never copied anywhere: it is written straight into the API's env file, the
// account gets free testnet XLM from friendbot and a USDC trustline, and only
// the public key is printed. Send test USDC to that public key afterwards.
// Safe to run again: an existing key is kept.
//
//   docker compose run --rm --user root -v ./secrets:/secrets api \
//     node --import tsx services/api/src/new-faucet-key.ts /secrets/api.env
import { appendFileSync, readFileSync } from "node:fs";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { HORIZON_URL, USDC_ISSUER } from "@payline/stellar";

const NAME = "FAUCET_SECRET";
const file = process.argv[2];
if (!file) {
  console.error("usage: new-faucet-key.ts <path to api.env>");
  process.exit(2);
}

const text = readFileSync(file, "utf8");
const existing = new RegExp(`^${NAME}=(S[A-Z2-7]{55})\\s*$`, "m").exec(text)?.[1];
const key = existing ? Keypair.fromSecret(existing) : Keypair.random();
if (!existing) {
  appendFileSync(file, `${text.endsWith("\n") || text === "" ? "" : "\n"}# The in-app test USDC faucet for passkey wallets (testnet; test USDC and XLM only)\n${NAME}=${key.secret()}\n`, {
    mode: 0o600,
  });
}

const funded = await fetch(`https://friendbot.stellar.org/?addr=${key.publicKey()}`);
// friendbot answers 400 for an account it has already funded; that is fine.
const note = funded.ok ? "funded with testnet XLM by friendbot" : funded.status === 400 ? "already funded" : `friendbot answered ${funded.status}`;

const horizon = new Horizon.Server(HORIZON_URL);
const usdc = new Asset("USDC", USDC_ISSUER);
const account = await horizon.loadAccount(key.publicKey());
const trusted = account.balances.some((b) => "asset_code" in b && b.asset_code === "USDC" && "asset_issuer" in b && b.asset_issuer === USDC_ISSUER);
if (!trusted) {
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .setTimeout(60)
    .build();
  tx.sign(key);
  await horizon.submitTransaction(tx);
}
console.log(`${existing ? "kept" : "added"} ${NAME} in ${file}`);
console.log(`faucet account ${key.publicKey()}: ${note}; USDC trustline ${trusted ? "already there" : "added"}`);
console.log("send it test USDC (faucet.circle.com takes this G... address), then restart the API: docker compose up -d api");
