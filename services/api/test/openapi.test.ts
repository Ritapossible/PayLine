// Keeps openapi.yaml in step with the server: every registered route is
// documented, every documented route exists, and the enums match the code.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { SOURCE_CHAINS } from "@payline/chains";
import { ERROR_STATUS } from "../src/errors.js";
import { FUNDING_FAILURES, FUNDING_STATUSES } from "../src/funding.js";
import { PAYOUT_STATUSES } from "../src/payouts.js";
import { LEG_STATUSES, RUN_STATUSES, TX_KINDS, TX_STATUSES } from "../src/payroll.js";
import { registeredRoutes } from "../src/server.js";
import { WEBHOOK_EVENTS } from "../src/webhooks.js";
import { harness, url, type Harness } from "./helpers.js";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

interface Operation {
  operationId?: string;
  summary?: string;
  security?: unknown[];
  responses?: Record<string, unknown>;
}
type Spec = {
  openapi: string;
  info: { description: string };
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
  components: { schemas: Record<string, { enum?: string[]; properties?: Record<string, { enum?: string[] }> }> };
};

const spec = parse(readFileSync(fileURLToPath(new URL("../../../openapi.yaml", import.meta.url)), "utf8")) as Spec;

const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
  METHODS.flatMap((m) => (item[m] ? [{ method: m.toUpperCase(), path, op: item[m] }] : [])),
);
const key = (method: string, path: string) => `${method} ${path}`;

describe("openapi.yaml", () => {
  it("is OpenAPI 3.1 for testnet", () => {
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.description).toContain("Live Stellar Testnet settlement · sandbox bank payout");
  });

  it("gives every operation a unique id, a summary and responses", () => {
    const ids = operations.map((o) => o.op.operationId);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { method, path, op } of operations) {
      expect(op.summary, key(method, path)).toBeTruthy();
      expect(Object.keys(op.responses ?? {}).length, key(method, path)).toBeGreaterThan(0);
    }
  });

  it("has no $ref that points nowhere", () => {
    const refs = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        for (const [k, child] of Object.entries(v)) {
          if (k === "$ref" && typeof child === "string") refs.add(child);
          else walk(child);
        }
      }
    };
    walk(spec);
    for (const ref of refs) {
      expect(ref.startsWith("#/"), ref).toBe(true);
      const target = ref
        .slice(2)
        .split("/")
        .reduce<unknown>((node, part) => (node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined), spec);
      expect(target, ref).toBeDefined();
    }
  });

  it("lists the same error codes, statuses and webhook events as the code", () => {
    const s = spec.components.schemas;
    expect(new Set(s["Error"]?.properties?.["code"]?.enum)).toEqual(new Set([...Object.keys(ERROR_STATUS), "internal"]));
    expect(new Set(s["PayoutStatus"]?.enum)).toEqual(new Set(PAYOUT_STATUSES));
    expect(new Set(s["WebhookEvent"]?.enum)).toEqual(new Set(WEBHOOK_EVENTS));
    expect(new Set(s["PayrollRunStatus"]?.enum)).toEqual(new Set(RUN_STATUSES));
    expect(new Set(s["PayrollLegStatus"]?.enum)).toEqual(new Set(LEG_STATUSES));
    expect(new Set(s["PreparedTransaction"]?.properties?.["status"]?.enum)).toEqual(new Set(TX_STATUSES));
    expect(new Set(s["PreparedTransaction"]?.properties?.["kind"]?.enum)).toEqual(new Set(TX_KINDS));
    expect(new Set(s["FundingStatus"]?.enum)).toEqual(new Set(FUNDING_STATUSES));
    expect(new Set(s["FundingSourceChain"]?.enum)).toEqual(new Set(SOURCE_CHAINS));
    const failure = (s["FundingIntent"]?.properties?.["failure"] as { properties?: Record<string, { enum?: string[] }> } | undefined)?.properties?.["code"]?.enum;
    expect(new Set(failure)).toEqual(new Set(FUNDING_FAILURES));
  });
});

describe.skipIf(!url)("openapi.yaml and the server", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness({ demoPayroll: {}, faucet: {} });
  });
  afterAll(() => h.close());

  it("documents exactly the routes the server has", () => {
    const served = new Set(registeredRoutes(h.app).map((r) => key(r.method, r.url.replace(/:([A-Za-z_]+)/g, "{$1}"))));
    const documented = new Set(operations.map((o) => key(o.method, o.path)));
    expect([...served].filter((r) => !documented.has(r)), "served but not in openapi.yaml").toEqual([]);
    expect([...documented].filter((r) => !served.has(r)), "in openapi.yaml but not served").toEqual([]);
  });

  it("marks as keyless exactly the GET routes that answer without sign-in", async () => {
    for (const { path, op } of operations.filter((o) => o.method === "GET")) {
      const target = path.replace("{id}", "po_none") + (path === "/v1/auth/stellar" ? "?account=x" : path === "/v1/public/price" ? "?amount_ngn=1000" : "");
      const res = await h.app.inject({ method: "GET", url: target });
      const keyless = Array.isArray(op.security) && op.security.length === 0;
      if (keyless) expect(res.statusCode, `GET ${path}`).not.toBe(401);
      else expect(res.statusCode, `GET ${path}`).toBe(401);
    }
  });
});
