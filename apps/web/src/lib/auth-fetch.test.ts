import { describe, expect, it } from "vitest";
import { bearerFetch } from "./auth-fetch";

describe("bearerFetch", () => {
  it("adds a fresh token to every request and keeps the rest", async () => {
    const seen: { auth: string | null; type: string | null; body: string; method: string }[] = [];
    let n = 0;
    const call = bearerFetch(
      async () => `token-${++n}`,
      async (input) => {
        const request = input as Request;
        seen.push({ auth: request.headers.get("authorization"), type: request.headers.get("content-type"), body: await request.text(), method: request.method });
        return new Response("{}", { status: 200 });
      },
    );

    await call(new Request("https://api.example/v1/me"));
    await call(new Request("https://api.example/v1/me/sign-in-methods", { method: "POST", headers: { "content-type": "application/json" }, body: '{"token":"x"}' }));

    expect(seen).toEqual([
      { auth: "Bearer token-1", type: null, body: "", method: "GET" },
      { auth: "Bearer token-2", type: "application/json", body: '{"token":"x"}', method: "POST" },
    ]);
  });

  it("replaces any authorization header already set", async () => {
    let auth: string | null = null;
    const call = bearerFetch(
      async () => "fresh",
      async (input) => {
        auth = (input as Request).headers.get("authorization");
        return new Response(null, { status: 204 });
      },
    );
    await call(new Request("https://api.example/v1/me", { headers: { authorization: "Bearer stale" } }));
    expect(auth).toBe("Bearer fresh");
  });

  it("does not call the API when there is no token", async () => {
    let called = false;
    const call = bearerFetch(
      () => Promise.reject(new Error("signed out")),
      async () => {
        called = true;
        return new Response(null);
      },
    );
    await expect(call(new Request("https://api.example/v1/me"))).rejects.toThrow("signed out");
    expect(called).toBe(false);
  });
});
