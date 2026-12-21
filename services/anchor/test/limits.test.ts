import { describe, expect, it } from "vitest";
import { RateLimiter, RateLimited, ipKey } from "../src/http/limits.js";
import { isSepRoute, pathOnly } from "../src/http/server.js";

describe("rate limits", () => {
  it("counts per caller in fixed windows", () => {
    let now = 120_000;
    const limiter = new RateLimiter({ limits: { bank_account: 2 }, now: () => now });
    limiter.hit("bank_account", "G1");
    limiter.hit("bank_account", "G1");
    expect(() => limiter.hit("bank_account", "G1")).toThrow(RateLimited);
    limiter.hit("bank_account", "G2");
    now += 60_000;
    limiter.hit("bank_account", "G1");
  });

  it("counts IPv6 callers per /64 and IPv4 as is", () => {
    expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
    expect(ipKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(ipKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });
});

describe("what the anchor logs and opens to browsers", () => {
  it("logs paths without query strings", () => {
    expect(pathOnly("/sep6/withdraw?asset_code=USDC&bank_account_number=0123456789")).toBe("/sep6/withdraw");
    expect(pathOnly("/sep24/form/tx_1?token=secret")).toBe("/sep24/form/tx_1");
  });

  it("treats only SEP routes as cross-origin APIs", () => {
    for (const url of ["/.well-known/stellar.toml", "/auth?account=G", "/sep6/info", "/kyc/customer", "/sep24/transaction?id=x", "/sep31/transactions", "/sep38/quote"]) {
      expect(isSepRoute(url), url).toBe(true);
    }
    for (const url of ["/payouts", "/bank-accounts", "/payroll/legs", "/health", "/sep24/form/tx_1?token=x", "/transactions/tx_1"]) {
      expect(isSepRoute(url), url).toBe(false);
    }
  });
});
