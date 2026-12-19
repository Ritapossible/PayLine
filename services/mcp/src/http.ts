// Streamable HTTP for the hosted server (https://mcp.payline.r3ta.xyz/mcp). It is
// stateless: each POST gets a fresh server and transport, so any number of
// copies can run behind a load balancer with nothing shared.
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { PaylineClient } from "./client.js";
import { createServer } from "./tools.js";

const MAX_BODY = 1024 * 1024;

export interface HttpOptions {
  readonly client: PaylineClient;
  /**
   * Behind a proxy: take the caller's address from X-Forwarded-For. A number
   * trusts that many proxy hops (1 behind Railway and the like), so a forged
   * header changes nothing; `true` takes the leftmost address, for a proxy that
   * overwrites the header.
   */
  readonly trustProxy?: boolean | number;
}

export function callerIp(req: Pick<IncomingMessage, "headers" | "socket">, trustProxy: boolean | number): string | undefined {
  const socket = req.socket.remoteAddress ?? undefined;
  const forwarded = req.headers["x-forwarded-for"];
  if (trustProxy === false || typeof forwarded !== "string") return socket;
  const hops = forwarded.split(",").map((a) => a.trim()).filter(Boolean);
  if (trustProxy === true) return hops[0] ?? socket;
  // The nearest proxy is the socket; each trusted hop steps one address further back.
  const chain = socket ? [...hops, socket] : hops;
  return chain[Math.max(0, chain.length - 1 - trustProxy)];
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const jsonRpcError = (res: ServerResponse, status: number, message: string) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
};

/** A request handler for node:http that serves MCP at /mcp and a health check at /health. */
export function mcpHandler(o: HttpOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, network: "stellar:testnet" }));
      return;
    }
    if (path !== "/mcp") {
      jsonRpcError(res, 404, "not found; MCP is served at /mcp");
      return;
    }
    // Stateless server: no sessions to stream to or close.
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      jsonRpcError(res, 405, "this server is stateless; send JSON-RPC requests with POST");
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch (error) {
      jsonRpcError(res, 400, `could not read the request: ${(error as Error).message}`);
      return;
    }
    const ip = callerIp(req, o.trustProxy ?? false);
    const server = createServer({ client: o.client, context: () => (ip ? { callerIp: ip } : {}) });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }) // no sessionIdGenerator: stateless;
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) jsonRpcError(res, 500, `internal error: ${(error as Error).message}`);
    }
  };
}
