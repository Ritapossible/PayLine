import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString } from "openapi-typescript";
import { describe, expect, it } from "vitest";

describe("generated types", () => {
  it("match openapi.yaml (run pnpm -F @payline/sdk generate after changing it)", async () => {
    const spec = new URL("../../../openapi.yaml", import.meta.url);
    const generated = astToString(await openapiTS(spec));
    const committed = readFileSync(fileURLToPath(new URL("../src/schema.ts", import.meta.url)), "utf8");
    const body = (s: string) => s.replace(/^\/\*\*[\s\S]*?\*\/\s*/, "").trim();
    expect(body(committed)).toBe(body(generated));
  });
});
