// The six Payline tools (API.md, "MCP server"). Each is a thin call to the
// Payline API's keyless routes. None of them signs anything or holds money:
// create_payout returns x402 payment requirements, and money moves only when
// the agent's own wallet signs them and the signed payment is sent back.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { PaylineError, type CallContext, type PaylineClient } from "./client.js";

export const SETTLEMENT = "Live Stellar Testnet settlement · sandbox bank payout";

const amountNgn = z
  .string()
  .regex(/^[0-9]{1,10}(\.[0-9]{1,2})?$/, "a naira amount as a string, up to 2 decimals, e.g. \"50000\" or \"1500.50\"")
  .describe("Naira to deliver to the bank account, as a string with up to 2 decimals, e.g. \"50000\"");
const bankCode = z.string().regex(/^[0-9]{3,6}$/).describe("The bank's code from list_banks, e.g. \"058\" for Guaranty Trust Bank");
const accountNumber = z.string().regex(/^[0-9]{10}$/).describe("The 10-digit NUBAN account number");
const payoutId = z.string().regex(/^po_[0-9A-Za-z]{1,40}$/).describe("The payout id (po_...) from create_payout");

const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
const fail = (error: unknown): CallToolResult => {
  if (error instanceof PaylineError) return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: error.code, message: error.message }, null, 2) }] };
  throw error;
};
async function run(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await work());
  } catch (error) {
    return fail(error);
  }
}

export interface ToolsOptions {
  readonly client: PaylineClient;
  /** Who is calling, for the API's per-caller limits. Called once per tool call. */
  readonly context?: () => CallContext;
}

/** A fresh MCP server with the six tools. One per connection (stdio) or per request (stateless HTTP). */
export function createServer(o: ToolsOptions): McpServer {
  const server = new McpServer(
    { name: "payline", title: "Payline: pay Nigerian bank accounts in naira from USDC", version: "0.1.0" },
    {
      instructions: [
        "Payline pays Nigerian bank accounts in naira from USDC on Stellar. This server runs on Stellar testnet with a sandbox bank, so no real money moves.",
        "Flow: list_banks to find the bank code, quote_naira_payout to see the price and the account holder's name, then create_payout.",
        "create_payout returns x402 payment requirements. This server holds no wallet and signs nothing: your own wallet signs the USDC transfer, and you send the signed payment back with create_payout (payment_signature).",
        "Always compare the account_name with who you mean to pay, and stop on a mismatch. Agent limits on testnet: ₦50,000 per payout, ₦100,000 per 24 hours per wallet and per bank account.",
      ].join(" "),
    },
  );
  const ctx = () => o.context?.() ?? {};
  const { client } = o;

  server.registerTool(
    "list_banks",
    {
      title: "List Nigerian banks",
      description: "Nigerian banks and their codes. Pass `search` to filter by name (the full list has hundreds of banks). Moves no money.",
      inputSchema: { search: z.string().max(60).optional().describe("Part of the bank's name, e.g. \"guaranty\" or \"opay\"") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ search }) =>
      run(async () => {
        const banks = await client.listBanks(ctx());
        const needle = search?.trim().toLowerCase();
        const found = needle ? banks.filter((b) => b.name.toLowerCase().includes(needle)) : banks;
        return { count: found.length, banks: found };
      }),
  );

  server.registerTool(
    "resolve_bank_account",
    {
      title: "Check a bank account's name",
      description: "Looks up the account holder's name with the bank, before any money moves. Moves no money.",
      inputSchema: { bank_code: bankCode, account_number: accountNumber },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ bank_code, account_number }) => run(() => client.resolveAccount(bank_code, account_number, ctx())),
  );

  server.registerTool(
    "quote_naira_payout",
    {
      title: "Price a naira payout",
      description:
        "What it costs now, in USDC, to deliver a naira amount to a bank account, with the account holder's name from the bank. The fee is its own line, never inside the rate. Indicative: the firm quote (held for 5 minutes) comes with create_payout. Moves no money.",
      inputSchema: { amount_ngn: amountNgn, bank_code: bankCode, account_number: accountNumber },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ amount_ngn, bank_code, account_number }) =>
      run(async () => {
        const c = ctx();
        const [account, price] = await Promise.all([client.resolveAccount(bank_code, account_number, c), client.price(amount_ngn, c)]);
        return {
          amount_ngn: price["amount_ngn"],
          pay_usdc: price["pay_usdc"],
          fee_usdc: price["fee_usdc"],
          total_usdc: price["total_usdc"],
          bank: { code: account["bank_code"], name: account["bank_name"], account_number: account["account_number"], account_name: account["account_name"] },
          indicative: true,
          next: "If account_name is who you mean to pay, call create_payout with a reference of your own. Otherwise stop.",
          settlement: SETTLEMENT,
        };
      }),
  );

  server.registerTool(
    "create_payout",
    {
      title: "Create a naira payout (pay with x402)",
      description: [
        "Creates a payout and returns its x402 payment requirements: a firm quote with the account name masked (first letters only; check the full name with quote_naira_payout first), and exactly how much USDC to send.",
        "This tool never pays: money moves only when your own wallet signs the requirement (scheme exact, network stellar:testnet) and you call this tool again with the same arguments plus payment_signature (the base64 PAYMENT-SIGNATURE value).",
        "You can also pay the returned resource URL directly with any x402 client. `reference` is your idempotency key: the same reference always means the same payout, and a payment is never settled twice.",
        "Limits on testnet: ₦50,000 per payout, ₦100,000 per 24 hours.",
      ].join(" "),
      inputSchema: {
        amount_ngn: amountNgn,
        bank_code: bankCode,
        account_number: accountNumber,
        reference: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).describe("Your own id for this payment (1 to 64 letters, digits or _ . : -), e.g. an invoice number"),
        refund_to: z.string().regex(/^G[A-Z2-7]{55}$/).describe("Your wallet's G... address. A failed bank payout is refunded here, and it scopes your references"),
        payment_signature: z.string().min(16).max(32_768).optional().describe("Your signed x402 payment (base64), sent on the second call. Leave it out on the first call"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ payment_signature, ...request }) =>
      run(async () => {
        const answer = await client.x402Payout(request, payment_signature, ctx());
        const b = answer.body;
        if (answer.status === 402) {
          const payout = (b["payout"] ?? {}) as Record<string, unknown>;
          return {
            status: "payment_required",
            ...(typeof b["error"] === "string" ? { error: b["error"] } : {}),
            payout_id: payout["id"],
            quote: b["quote"],
            payment_required: { x402Version: b["x402Version"], resource: b["resource"], accepts: b["accepts"] },
            payment_required_header: answer.header,
            how_to_pay: [
              "1. Check that quote.bank.account_name (masked, first letters only) matches the full name from quote_naira_payout. Stop if it is not who you mean to pay.",
              "2. Sign accepts[0] with your own Stellar wallet using an x402 client for the exact scheme on stellar:testnet (for example @x402/stellar).",
              "3. Call create_payout again with the same arguments and payment_signature set to the encoded payment.",
              "4. Read get_payout until status is paid, then get_receipt.",
            ],
            settlement: SETTLEMENT,
          };
        }
        return {
          status: answer.status === 200 ? "paid" : "settling",
          payout: b,
          ...(answer.header ? { payment_response_header: answer.header } : {}),
          next: "Read get_payout until status is paid (the bank transfer follows the on-chain receipt), then get_receipt.",
        };
      }),
  );

  server.registerTool(
    "get_payout",
    {
      title: "Get a payout's status",
      description:
        "A payout created with create_payout: awaiting_funds, funded, settled (on-chain receipt), paying_bank, paid, or expired, refunding, refunded, needs_support. Moves no money.",
      inputSchema: { payout_id: payoutId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ payout_id }) => run(() => client.getPayout(payout_id, ctx())),
  );

  server.registerTool(
    "get_receipt",
    {
      title: "Get a payout's receipt",
      description:
        "The payout's receipt: naira delivered, the executed rate against the CBN rate (gap in bps and in words), the fee on its own line, the bank reference and the on-chain receipt transaction once written. Moves no money.",
      inputSchema: { payout_id: payoutId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ payout_id }) => run(() => client.getReceipt(payout_id, ctx())),
  );

  return server;
}
