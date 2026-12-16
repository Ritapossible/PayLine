import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PaylineClient } from "../src/client.js";
import { mcpHandler } from "../src/http.js";
import { createServer } from "../src/tools.js";

const AGENT = `G${"A".repeat(55)}`;
const PAYOUT = {
  id: "po_01M9YNAWATJPGV9SGMHADSGV4S",
  status: "awaiting_funds",
  reference: "inv-1",
  amount_ngn: "20000.00",
  total_usdc: "36.3324439",
  network: "stellar:testnet",
};
const QUOTE = { id: "qt_1", amount_ngn: "20000.00", total_usdc: "36.3324439", fee_usdc: "0.1807585", bank: { code: "058", account_name: "ADA OKAFOR" } };
const ACCEPTS = [{ scheme: "exact", network: "stellar:testnet", amount: "363324439", payTo: `G${"B".repeat(55)}`, asset: `C${"C".repeat(55)}`, maxTimeoutSeconds: 120 }];

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Stands in for the Payline API: answers the keyless routes and records what it was sent. */
class FakeApi {
  readonly seen: Seen[] = [];
  down = false;
  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.seen.push({ method: init?.method ?? "GET", path: url.pathname + url.search, headers, body });
    if (this.down) throw new Error("connect ECONNREFUSED");
    const json = (status: number, value: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...extra } });
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    switch (key) {
      case "GET /v1/banks":
        return json(200, { data: [{ code: "044", name: "Access Bank" }, { code: "058", name: "Guaranty Trust Bank" }, { code: "999992", name: "OPay" }] });
      case "POST /v1/public/bank-accounts/resolve":
        if ((body as { account_number: string }).account_number !== "0123456789") return json(422, { code: "account_not_found", message: "the bank could not find this account" });
        return json(200, { bank_code: "058", bank_name: "Guaranty Trust Bank", account_number: "******6789", account_name: "ADA OKAFOR" });
      case "GET /v1/public/price":
        return json(200, { amount_ngn: "20000.00", pay_usdc: "14.4606742", fee_usdc: "0.0723034", total_usdc: "14.5329776", indicative: true });
      case "POST /v1/x402/payouts":
        if (headers["payment-signature"]) return json(200, { ...PAYOUT, status: "funded" }, { "payment-response": "cmVzcG9uc2U=" });
        return json(402, { x402Version: 2, resource: { url: "http://api.test/v1/x402/payouts" }, accepts: ACCEPTS, quote: QUOTE, payout: PAYOUT }, { "payment-required": "cmVxdWlyZWQ=" });
      case `GET /v1/x402/payouts/${PAYOUT.id}`:
        return json(200, PAYOUT);
      case `GET /v1/x402/payouts/${PAYOUT.id}/receipt`:
        return json(200, { payout_id: PAYOUT.id, gap_bps: 100, gap: "You received 1% fewer naira than the CBN rate", receipt: null });
      default:
        return json(404, { code: "not_found", message: "no such payout" });
    }
  };
}

const text = (r: unknown) => JSON.parse(((r as CallToolResult).content[0] as { text: string }).text) as Record<string, unknown>;

describe("Payline MCP tools", () => {
  let api: FakeApi;
  let client: Client;
  beforeEach(async () => {
    api = new FakeApi();
    const server = createServer({ client: new PaylineClient({ baseUrl: "http://api.test", fetch: api.fetch }), context: () => ({ callerIp: "203.0.113.7" }) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test-agent", version: "1.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  it("offers the six tools from API.md, and only create_payout is not read-only", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["create_payout", "get_payout", "get_receipt", "list_banks", "quote_naira_payout", "resolve_bank_account"]);
    expect(tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name)).toEqual(["create_payout"]);
    expect(client.getInstructions()).toContain("holds no wallet and signs nothing");
  });

  it("lists banks, filtered by name", async () => {
    const all = text(await client.callTool({ name: "list_banks", arguments: {} }));
    expect(all["count"]).toBe(3);
    const some = text(await client.callTool({ name: "list_banks", arguments: { search: "guaranty" } }));
    expect(some).toEqual({ count: 1, banks: [{ code: "058", name: "Guaranty Trust Bank" }] });
  });

  it("prices a payout with the bank's account name, and passes the caller on for the API's limits", async () => {
    const q = text(await client.callTool({ name: "quote_naira_payout", arguments: { amount_ngn: "20000", bank_code: "058", account_number: "0123456789" } }));
    expect(q).toMatchObject({ amount_ngn: "20000.00", fee_usdc: "0.0723034", total_usdc: "14.5329776", bank: { account_name: "ADA OKAFOR" }, indicative: true });
    expect(api.seen.every((s) => s.headers["x-forwarded-for"] === "203.0.113.7")).toBe(true);
  });

  it("returns x402 requirements from create_payout and moves no money on its own", async () => {
    const args = { amount_ngn: "20000", bank_code: "058", account_number: "0123456789", reference: "inv-1", refund_to: AGENT };
    const r = text(await client.callTool({ name: "create_payout", arguments: args }));
    expect(r).toMatchObject({
      status: "payment_required",
      payout_id: PAYOUT.id,
      quote: { bank: { account_name: "ADA OKAFOR" } },
      payment_required: { x402Version: 2, accepts: ACCEPTS },
      payment_required_header: "cmVxdWlyZWQ=",
    });
    expect(api.seen.at(-1)).toMatchObject({ method: "POST", path: "/v1/x402/payouts", body: args });
    expect(api.seen.at(-1)?.headers["payment-signature"]).toBeUndefined();

    // The agent's own wallet signed; the server only forwards the signed payment.
    const paid = text(await client.callTool({ name: "create_payout", arguments: { ...args, payment_signature: "c2lnbmVkLXBheW1lbnQtYnktYWdlbnQ=" } }));
    expect(paid).toMatchObject({ status: "paid", payout: { id: PAYOUT.id, status: "funded" }, payment_response_header: "cmVzcG9uc2U=" });
    expect(api.seen.at(-1)?.headers["payment-signature"]).toBe("c2lnbmVkLXBheW1lbnQtYnktYWdlbnQ=");
  });

  it("reads a payout and its receipt", async () => {
    expect(text(await client.callTool({ name: "get_payout", arguments: { payout_id: PAYOUT.id } }))).toMatchObject({ id: PAYOUT.id });
    expect(text(await client.callTool({ name: "get_receipt", arguments: { payout_id: PAYOUT.id } }))).toMatchObject({ gap: "You received 1% fewer naira than the CBN rate" });
  });

  it("passes the API's errors to the agent as tool errors", async () => {
    const missing = await client.callTool({ name: "resolve_bank_account", arguments: { bank_code: "058", account_number: "0000000000" } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toEqual({ code: "account_not_found", message: "the bank could not find this account" });
    api.down = true;
    const down = await client.callTool({ name: "get_payout", arguments: { payout_id: PAYOUT.id } });
    expect(down.isError).toBe(true);
    expect(text(down)).toMatchObject({ code: "api_unavailable" });
  });

  it("refuses bad input before calling the API", async () => {
    const bad = await client.callTool({ name: "resolve_bank_account", arguments: { bank_code: "058", account_number: "12345" } });
    expect(bad.isError).toBe(true);
    expect(api.seen).toHaveLength(0);
  });
});

describe("Payline MCP over streamable HTTP", () => {
  let http: Server;
  let base: string;
  const api = new FakeApi();
  beforeAll(async () => {
    http = createHttpServer(mcpHandler({ client: new PaylineClient({ baseUrl: "http://api.test", fetch: api.fetch }) }));
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => http.close(() => done())));

  it("serves the tools statelessly at /mcp", async () => {
    const client = new Client({ name: "http-agent", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(6);
    const banks = text(await client.callTool({ name: "list_banks", arguments: { search: "opay" } }));
    expect(banks["count"]).toBe(1);
    await client.close();
  });

  it("answers health checks and refuses other paths and methods", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
  });
});
