import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";
import { callerIp } from "../src/http.js";

const req = (forwarded: string | undefined, remoteAddress = "10.9.9.9") => ({
  headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
  socket: { remoteAddress },
}) as unknown as Parameters<typeof callerIp>[0];

describe("MCP config for a deployment", () => {
  it("listens on PORT when the host sets it, with MCP_PORT winning", () => {
    expect(readConfig({}).port).toBe(8789);
    expect(readConfig({ PORT: "4100" }).port).toBe(4100);
    expect(readConfig({ PORT: "4100", MCP_PORT: "4200" }).port).toBe(4200);
  });

  it("reads MCP_TRUST_PROXY as false, true or a hop count", () => {
    expect(readConfig({}).trustProxy).toBe(false);
    expect(readConfig({ MCP_TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(readConfig({ MCP_TRUST_PROXY: "1" }).trustProxy).toBe(1);
    expect(() => readConfig({ MCP_TRUST_PROXY: "0" })).toThrow(ConfigError);
    expect(() => readConfig({ MCP_TRUST_PROXY: "yes" })).toThrow(ConfigError);
    expect(() => readConfig({ STELLAR_NETWORK: "public" })).toThrow(/testnet only/);
  });

  it("with one trusted hop, forwards the address the platform proxy saw, not a forged one", () => {
    expect(callerIp(req("1.2.3.4, 203.0.113.7"), 1)).toBe("203.0.113.7");
    expect(callerIp(req("203.0.113.7"), 1)).toBe("203.0.113.7");
    expect(callerIp(req(undefined), 1)).toBe("10.9.9.9");
    expect(callerIp(req("1.2.3.4, 203.0.113.7"), false)).toBe("10.9.9.9");
    expect(callerIp(req("1.2.3.4, 203.0.113.7"), true)).toBe("1.2.3.4");
  });
});
