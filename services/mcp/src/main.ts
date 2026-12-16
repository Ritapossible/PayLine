/**
 * The Payline MCP server over streamable HTTP, at /mcp. It calls the Payline
 * API's keyless routes, holds no wallet and signs nothing.
 */
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PaylineClient } from "./client.js";
import { loadEnvFile, readConfig } from "./config.js";
import { mcpHandler } from "./http.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const config = readConfig();
const http = createServer(mcpHandler({ client: new PaylineClient({ baseUrl: config.apiUrl }), trustProxy: config.trustProxy }));
http.listen(config.port, "0.0.0.0", () => console.log(`${new Date().toISOString()} Payline MCP on http://localhost:${config.port}/mcp (API ${config.apiUrl})`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => http.close());
