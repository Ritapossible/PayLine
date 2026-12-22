import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildCsp, originOf } from "./csp";
import { RELOAD_TO_TOP_SCRIPT } from "./reload-to-top";

const hash = createHash("sha256").update(RELOAD_TO_TOP_SCRIPT).digest("base64");

function directive(csp: string, name: string): string[] {
  const found = csp.split("; ").find((d) => d.startsWith(`${name} `));
  return found ? found.split(" ").slice(1) : [];
}

describe("buildCsp", () => {
  it("locks session pages to the nonce and the reload script's hash", () => {
    const csp = buildCsp({ apiOrigin: "https://api.payline.example", privy: false, reloadScriptHash: hash, nonce: "abc" });
    expect(directive(csp, "script-src")).toEqual(["'nonce-abc'", `'sha256-${hash}'`, "'strict-dynamic'", "'self'"]);
    expect(directive(csp, "script-src")).not.toContain("'unsafe-inline'");
    expect(directive(csp, "connect-src")).toEqual(["'self'", "https://api.payline.example", "https://horizon-testnet.stellar.org"]);
    expect(directive(csp, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(csp, "object-src")).toEqual(["'none'"]);
    expect(directive(csp, "base-uri")).toEqual(["'self'"]);
  });

  it("lets prerendered pages run inline scripts from this site only", () => {
    const csp = buildCsp({ apiOrigin: null, privy: false, reloadScriptHash: hash });
    expect(directive(csp, "script-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(directive(csp, "script-src")).not.toContain("'unsafe-eval'");
  });

  it("opens only Privy's hosts when email sign-in is on", () => {
    const csp = buildCsp({ apiOrigin: null, privy: true, reloadScriptHash: hash, nonce: "n" });
    expect(directive(csp, "frame-src")).toContain("https://auth.privy.io");
    expect(directive(csp, "connect-src")).toContain("https://auth.privy.io");
    expect(directive(buildCsp({ apiOrigin: null, privy: false, reloadScriptHash: hash }), "frame-src")).toEqual(["'none'"]);
  });

  it("allows eval and dev sockets only in development", () => {
    const csp = buildCsp({ apiOrigin: "http://localhost:8788", privy: false, reloadScriptHash: hash, nonce: "n", dev: true });
    expect(directive(csp, "script-src")).toContain("'unsafe-eval'");
    expect(directive(csp, "connect-src")).toContain("ws:");
  });
});

describe("originOf", () => {
  it("keeps the origin of an http(s) URL", () => {
    expect(originOf("https://api.payline.example/v1/")).toBe("https://api.payline.example");
    expect(originOf("javascript:alert(1)")).toBeNull();
    expect(originOf("")).toBeNull();
  });
});
