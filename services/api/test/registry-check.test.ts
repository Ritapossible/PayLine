import { describe, expect, it } from "vitest";
import { decodeConfig, requireCurrentRegistry } from "../src/registry.js";
import { FakeRegistry } from "./fake-registry.js";

describe("requireCurrentRegistry", () => {
  it("starts against the current payline_registry", async () => {
    const logs: string[] = [];
    await expect(requireCurrentRegistry(new FakeRegistry(), (m) => logs.push(m))).resolves.toBeUndefined();
    expect(logs).toEqual([]);
  });

  it("refuses to start against an older payline_registry and says to redeploy", async () => {
    const registry = new FakeRegistry();
    registry.old = true;
    await expect(requireCurrentRegistry(registry, () => undefined)).rejects.toThrow(/older payline_registry.*pnpm deploy:registry/);
  });

  it("refuses to start against a single-employer payline_registry", async () => {
    const registry = new FakeRegistry();
    registry.config = () => Promise.resolve(decodeConfig({ admin: "A", treasury: "T", token: "U", anchor: "N", settler: "S", fee_to: "F", fee_bps: 50 }));
    await expect(requireCurrentRegistry(registry, () => undefined)).rejects.toThrow(/single-employer payline_registry.*pnpm deploy:registry/);
  });

  it("starts and logs when Soroban RPC does not answer", async () => {
    const registry = new FakeRegistry();
    registry.failing = true;
    const logs: string[] = [];
    await expect(requireCurrentRegistry(registry, (m) => logs.push(m))).resolves.toBeUndefined();
    expect(logs.join("\n")).toMatch(/could not check payline_registry/);
  });
});
