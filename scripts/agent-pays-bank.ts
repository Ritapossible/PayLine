/**
 * An AI agent pays a Nigerian bank account through x402, live on Stellar testnet.
 *
 * Written the way an outside agent would: plain fetch, the public x402 client
 * (@x402/core + @x402/stellar) and the agent's own wallet. No API key, no
 * Payline code. The agent:
 *
 *   1. asks for a ₦1,500 payout and gets 402 Payment Required, with the quote,
 *      the account holder's name and the exact USDC to pay;
 *   2. checks the name and the price against its own rules (its wallet also has
 *      its own per-payment cap, set below, separate from Payline's);
 *   3. signs a USDC transfer of exactly that amount to the anchor account behind
 *      the payout's deposit address and sends the request again with the
 *      PAYMENT-SIGNATURE header; Payline settles it through the x402
 *      facilitator and answers 200 with PAYMENT-RESPONSE;
 *   4. follows the payout until the bank transfer is sent;
 *   5. shows that Payline refuses a payout over its per-payment cap before any
 *      quote or payment exists.
 *
 * Needs the anchor and the API running (pnpm anchor, pnpm api) and a funded
 * agent wallet (pnpm setup:testnet). Saves the proof under "agent" in
 * deploy/testnet.json.
 */
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MuxedAccount } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { ROOT, mergeDeploy } from "@payline/stellar";
import { EnvFile } from "./lib/env-file.js";

const NETWORK = "stellar:testnet";
const BANK_CODE = "058"; // GTBank
const ACCOUNT_NUMBER = "0554772814";
const AMOUNT_NGN = "1500";
/** The most this agent will pay for one payout, whatever a server asks for. */
const AGENT_MAX_USD = "$5";

const env = new EnvFile(resolve(ROOT, ".env"));
const base = (env.get("API_BASE_URL") ?? `http://localhost:${env.get("API_PORT") ?? "8788"}`).replace(/\/+$/, "");
const signer = createEd25519Signer(env.require("AGENT_DEMO_SECRET"), NETWORK);

const client = x402Client.fromConfig({
  schemes: [{ network: NETWORK, client: new ExactStellarScheme(signer) }],
  spendControls: { maxAmountPerPayment: AGENT_MAX_USD },
});
const http = new x402HTTPClient(client);

interface Payout {
  id: string;
  status: string;
  amount_ngn: string;
  total_usdc: string;
  funding: { deposit_address: string; amount: string };
  stellar_tx: string | null;
  receipt: { tx: string; url: string } | null;
  bank_transfer_id: string | null;
  failure: string | null;
  x402: { state: string; payer: string | null; transaction: string | null } | null;
  settlement: string;
}
interface QuoteBody {
  total_usdc: string;
  fee_usdc: string;
  executed_rate: string;
  reference_rate: string;
  bank: { name: string; account_name: string };
}
type Offer = PaymentRequired & { quote: QuoteBody; payout: Payout };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`agent demo failed: ${message}`);
}

/** "1.2345" USDC in the token's smallest unit (USDC on Stellar has 7 decimals). */
function stroops(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount);
  assert(match, `not a USDC amount: ${amount}`);
  return BigInt(match[1] ?? "0") * 10_000_000n + BigInt((match[2] ?? "").padEnd(7, "0"));
}

async function post(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}/v1/x402/payouts`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const request = {
  amount_ngn: AMOUNT_NGN,
  bank_code: BANK_CODE,
  account_number: ACCOUNT_NUMBER,
  reference: `agent-demo-${Date.now().toString(36)}`,
  refund_to: signer.address,
};
console.log(`agent wallet ${signer.address}`);

// 1. Ask. No payment yet, so Payline answers 402 with the price.
const first = await post(request);
const firstText = await first.text();
assert(first.status === 402, `expected 402, got ${first.status}: ${firstText}`);
const offer = JSON.parse(firstText) as Offer;
const required = http.getPaymentRequiredResponse((name) => first.headers.get(name), offer);
const accepted = required.accepts[0];
assert(accepted, "no payment option offered");
console.log(
  `402: ₦${offer.payout.amount_ngn} to ${offer.quote.bank.account_name} at ${offer.quote.bank.name} costs ` +
    `${offer.quote.total_usdc} USDC (fee ${offer.quote.fee_usdc} shown separately), rate ${offer.quote.executed_rate} ` +
    `vs CBN ${offer.quote.reference_rate}; pay to ${accepted.payTo.slice(0, 12)}... on ${accepted.network}`,
);

// 2. The agent's own checks: the network, and that the amount it signs is the quoted total.
assert(accepted.network === NETWORK, "the server asked for another network");
const anchorAccount = MuxedAccount.fromAddress(offer.payout.funding.deposit_address, "0").baseAccount().accountId();
assert(accepted.payTo === anchorAccount, "payTo is not the anchor account behind this payout's deposit address");
assert(BigInt(accepted.amount) === stroops(offer.quote.total_usdc), "the amount to sign is not the quoted total");
assert(offer.quote.bank.account_name.trim().length > 0, "no account name to check");

// 3. Sign and send again. The wallet refuses anything over AGENT_MAX_USD before it signs.
const payload = await http.createPaymentPayload(required);
const paid = await post(request, http.encodePaymentSignatureHeader(payload));
const paidText = await paid.text();
assert(paid.status === 200, `expected 200 after paying, got ${paid.status}: ${paidText}`);
const settle = http.getPaymentSettleResponse((name) => paid.headers.get(name));
assert(settle.success, "PAYMENT-RESPONSE reports failure");
let payout = JSON.parse(paidText) as Payout;
console.log(`200: paid in ${settle.transaction} (x402 ${payout.x402?.state ?? "none"}); payout ${payout.id} is ${payout.status}`);

// Sending the same signed request again must not pay twice.
const replay = await post(request, http.encodePaymentSignatureHeader(payload));
assert(replay.status === 200 || replay.status === 202, `replay answered ${replay.status}`);
const replayed = (await replay.json()) as Payout;
assert(replayed.id === payout.id && replayed.x402?.transaction === settle.transaction, "replay must return the same payout");
assert(!replay.headers.get("payment-response"), "replay must not settle again");
console.log("replaying the same payment returns the same payout and settles nothing");

// 4. Follow the payout (public by id for x402 payouts) until the bank transfer is sent.
const seen = new Set<string>([payout.status]);
const deadline = Date.now() + 4 * 60_000;
while (!(payout.status === "paid" || (payout.status === "paying_bank" && payout.bank_transfer_id !== null))) {
  assert(!["refunding", "refunded", "needs_support", "expired"].includes(payout.status), `payout ended ${payout.status} (${payout.failure ?? ""})`);
  assert(Date.now() < deadline, `still ${payout.status} after 4 minutes`);
  await sleep(3000);
  const res = await fetch(`${base}/v1/x402/payouts/${payout.id}`);
  assert(res.status === 200, `read payout answered ${res.status}`);
  payout = (await res.json()) as Payout;
  if (!seen.has(payout.status)) {
    seen.add(payout.status);
    console.log(`payout ${payout.status}`);
  }
}
assert(payout.stellar_tx === settle.transaction, "the anchor must match the x402 transfer as this payout's deposit");
assert(payout.receipt, "no on-chain receipt");
console.log(`receipt ${payout.receipt.url}; Nomba transfer ${payout.bank_transfer_id ?? "(paid)"}`);
console.log(payout.settlement);

// 5. Over Payline's per-payment cap: refused before any quote, payout or payment.
const over = await post({ ...request, amount_ngn: "50000.01", reference: `${request.reference}-over` });
const overBody = (await over.json()) as { code?: string; message?: string };
assert(over.status === 422 && overBody.code === "over_payment_limit", `cap check answered ${over.status} ${JSON.stringify(overBody)}`);
console.log(`₦50,000.01 refused before any quote: ${overBody.message ?? ""}`);

mergeDeploy({
  agent: {
    checkedAt: new Date().toISOString(),
    wallet: signer.address,
    payout: payout.id,
    status: payout.status,
    amountNgn: payout.amount_ngn,
    totalUsdc: payout.total_usdc,
    x402Tx: settle.transaction,
    receiptTx: payout.receipt.tx,
    bankTransferId: payout.bank_transfer_id,
  },
});
console.log("agent demo passed; saved under agent in deploy/testnet.json");
