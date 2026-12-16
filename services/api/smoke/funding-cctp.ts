/**
 * Live check of treasury funding over Circle CCTP V2, Base Sepolia to Stellar
 * testnet: the treasury signs in, creates a funding intent, a test EVM wallet
 * burns faucet USDC with the two calls the API returns, the API links the burn,
 * waits for Circle's attestation, relays it to Circle's CctpForwarder and marks
 * the intent received once the Stellar transaction is confirmed.
 *
 *   pnpm api             # in one terminal, with CCTP_RELAYER_SECRET set
 *   pnpm smoke:funding   # in another
 *
 * Needs, in .env on your own machine: TREASURY_SECRET, and CCTP_SMOKE_EVM_KEY,
 * a throwaway test wallet holding Base Sepolia ETH for gas and USDC from
 * Circle's testnet faucet (https://faucet.circle.com). Never a real wallet.
 * CCTP_SMOKE_AMOUNT_USDC sets the amount (default 1).
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { createPublicClient, createWalletClient, erc20Abi, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { SOURCES } from "@payline/chains";
import { parseUnits } from "@payline/shared";
import { loadEnvFile } from "../src/config.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const base = (process.env["API_BASE_URL"]?.trim() || `http://localhost:${process.env["API_PORT"]?.trim() || "8788"}`).replace(/\/+$/, "");
const treasurySecret = process.env["TREASURY_SECRET"]?.trim();
if (!treasurySecret) throw new Error("TREASURY_SECRET is not set; run pnpm setup:testnet");
const evmKey = process.env["CCTP_SMOKE_EVM_KEY"]?.trim();
if (!evmKey || !/^0x[0-9a-fA-F]{64}$/.test(evmKey)) throw new Error("CCTP_SMOKE_EVM_KEY must be a throwaway test wallet's 0x-prefixed private key");
const amount = process.env["CCTP_SMOKE_AMOUNT_USDC"]?.trim() || "1";
const treasury = Keypair.fromSecret(treasurySecret);
const source = SOURCES.base_sepolia;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`funding smoke failed: ${message}`);
}

async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as T };
}

interface Funding {
  id: string;
  status: string;
  amount_usdc: string;
  treasury: string;
  burn: { chain_id: number; transactions: { step: string; chain_id: number; to: string; data: Hex; value: string }[] };
  credit_usdc: string | null;
  receive_tx_url: string | null;
  failure: { code: string; message: string } | null;
  code?: string;
  message?: string;
}

const challenge = await call<{ transaction: string }>("GET", `/v1/auth/stellar?account=${treasury.publicKey()}`);
assert(challenge.status === 200, `challenge answered ${challenge.status}`);
const tx = TransactionBuilder.fromXDR(challenge.body.transaction, Networks.TESTNET);
tx.sign(treasury);
const login = await call<{ token: string }>("POST", "/v1/auth/stellar", undefined, { transaction: tx.toXDR() });
assert(login.status === 200, `sign-in answered ${login.status}`);
const token = login.body.token;
console.log(`signed in as the treasury ${treasury.publicKey()}`);

const created = await call<Funding>("POST", "/v1/funding/cctp", token, { source_chain: "base_sepolia", amount_usdc: amount, reference: `smoke-${Date.now()}` });
assert(created.status === 201, `create answered ${created.status}: ${created.body.code ?? ""} ${created.body.message ?? ""}`);
const intent = created.body;
assert(intent.treasury === treasury.publicKey(), "the intent forwards to another account");
const [approve, burn] = intent.burn.transactions;
// Check the calls against Circle's addresses in @payline/chains rather than trusting the response alone.
assert(approve?.step === "approve" && approve.to.toLowerCase() === source.usdc.toLowerCase(), "approve is not on Base Sepolia USDC");
assert(burn?.step === "deposit_for_burn_with_hook" && burn.to.toLowerCase() === source.tokenMessengerV2.toLowerCase(), "burn is not on Circle's TokenMessengerV2");
assert(intent.burn.chain_id === baseSepolia.id, "not Base Sepolia");
console.log(`intent ${intent.id}: burn ${intent.amount_usdc} USDC on Base Sepolia, forward to the treasury`);

const account = privateKeyToAccount(evmKey as Hex);
const chain = createPublicClient({ chain: baseSepolia, transport: http() });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http() });
const units = parseUnits(amount, 6);
const balance = await chain.readContract({ address: source.usdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
assert(balance >= units, `${account.address} holds ${balance} USDC units on Base Sepolia; get test USDC from https://faucet.circle.com`);

for (const step of [approve, burn]) {
  const hash = await wallet.sendTransaction({ to: step.to as Hex, data: step.data, value: 0n });
  const receipt = await chain.waitForTransactionReceipt({ hash });
  assert(receipt.status === "success", `${step.step} reverted: ${hash}`);
  console.log(`${step.step}: ${source.explorer}${hash}`);
  if (step === burn) {
    const linked = await call<Funding>("POST", `/v1/funding/cctp/${intent.id}/burn`, token, { tx_hash: hash });
    assert(linked.status === 200, `linking the burn answered ${linked.status}: ${linked.body.code ?? ""}`);
  }
}

// Standard finality on Base Sepolia takes several minutes; Circle attests after that.
const deadline = Date.now() + 40 * 60_000;
let last = "";
for (;;) {
  const now = await call<Funding>("GET", `/v1/funding/cctp/${intent.id}`, token);
  const f = now.body;
  if (f.status !== last) console.log(`status: ${f.status}${f.credit_usdc ? ` (credit ${f.credit_usdc} USDC)` : ""}`);
  last = f.status;
  if (f.status === "received") {
    console.log(`received on Stellar: ${f.receive_tx_url}`);
    break;
  }
  assert(f.status !== "failed", `${f.failure?.code}: ${f.failure?.message}`);
  assert(Date.now() < deadline, "no Stellar receipt after 40 minutes");
  await new Promise((r) => setTimeout(r, 15_000));
}
