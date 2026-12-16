import { DEMO_LIMITS } from "@/lib/sample";

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const origin = new URL(request.url).origin;
  const body = `# PayLine

> USDC to naira payouts on Stellar. Pay any Nigerian bank account from a dashboard, a REST API, or an AI agent over x402 or MCP. Every payout prints our rate against the CBN official rate, with the fee on its own line, and writes a receipt on a Soroban contract.

Status: Stellar testnet only. The bank payout is a sandbox: no real naira moves. Not independently audited.

## Try it with no key (sample data, no money)

- [Demo description](${origin}/api/demo): banks, limits and endpoints as JSON
- [Name check](${origin}/api/demo/resolve?bank_code=058&account_number=0123456789): GET with bank_code and account_number
- [Quote](${origin}/api/demo/quote?bank_code=058&account_number=0123456789&amount_ngn=50000): GET with bank_code, account_number and amount_ngn (₦${DEMO_LIMITS.minNgn} to ₦${DEMO_LIMITS.maxNgn})
- [Demo page for people](${origin}/demo)
- [Sample receipt](${origin}/receipt/sample)

Every demo response carries "sample": true. Nothing is sent to a bank or written on-chain.

## For agents (live testnet)

- x402: POST /v1/x402/payouts on the PayLine API returns 402 Payment Required with the exact USDC amount. Sign the USDC payment and retry. No API key: the payment is the authorisation.
- MCP tools: list_banks, resolve_bank_account, quote_naira_payout, create_payout, get_payout, get_receipt.
- Testnet limits, enforced by the server in code: ₦50,000 a payout and ₦100,000 per rolling 24 hours for each paying wallet, refund wallet and bank account, and one settling payment at a time per wallet.

## For developers

- [API reference](https://github.com/Ritapossible/payline/blob/main/API.md): quotes, payouts, payroll, payees, webhooks
- [Source](https://github.com/Ritapossible/payline)
- Payouts are idempotent by reference. Webhooks carry a Payline-Signature header (t=, v1=).

## Rules

- Only a payee's owner can change where their pay goes.
- One payroll transaction pays every leg and writes every receipt.
- Amounts, quotes and caps are plain integer code. USDC has 7 decimals.
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" } });
}
