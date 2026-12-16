/**
 * The Payline MCP server over stdio, for Claude Desktop, Claude Code and other
 * local MCP clients. Logs go to stderr: stdout carries the protocol.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PaylineClient } from "./client.js";
import { loadEnvFile, readConfig } from "./config.js";
import { createServer } from "./tools.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
await createServer({ client: new PaylineClient({ baseUrl: config.apiUrl }) }).connect(new StdioServerTransport());
console.error(`Payline MCP on stdio (API ${config.apiUrl})`);
