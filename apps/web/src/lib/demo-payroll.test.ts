import { describe, expect, it } from "vitest";
import { demoPayrollApiUrl, forwardDemoPayroll } from "./demo-payroll";

describe("demo payroll forwarding", () => {
  it("uses the server-side API URL first and refuses plain http off localhost", () => {
    expect(demoPayrollApiUrl({ PAYLINE_API_URL: "https://api.payline.r3ta.xyz/", NEXT_PUBLIC_PAYLINE_API_URL: "https://other" })).toBe("https://api.payline.r3ta.xyz");
    expect(demoPayrollApiUrl({ NEXT_PUBLIC_PAYLINE_API_URL: "http://localhost:8788" })).toBe("http://localhost:8788");
    expect(demoPayrollApiUrl({ PAYLINE_API_URL: "http://api.example.com" })).toBeNull();
    expect(demoPayrollApiUrl({})).toBeNull();
  });

  it("answers 503 demo_off without an API, and passes the API's answers on", async () => {
    expect((await forwardDemoPayroll("POST", {})).status).toBe(503);
    const calls: [string, string | undefined][] = [];
    const fake = (status: number, body: unknown) =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push([String(url), init?.method]);
        return Response.json(body, { status });
      }) as typeof fetch;
    const env = { PAYLINE_API_URL: "https://api.payline.test" };
    const ok = await forwardDemoPayroll("POST", env, fake(201, { id: "pr_1", status: "settling" }));
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ id: "pr_1", status: "settling" });
    expect(calls).toEqual([["https://api.payline.test/v1/demo/payroll", "POST"]]);
    const limited = await forwardDemoPayroll("POST", env, fake(429, { code: "rate_limited", message: "the demo payroll runs again at 2026-12-22T10:16:58.213Z" }));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited", message: "the demo payroll runs again at 2026-12-22T10:16:58.213Z" } });
    const down = await forwardDemoPayroll("GET", env, (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch);
    expect(down.status).toBe(502);
  });
});
