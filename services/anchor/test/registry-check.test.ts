import { describe, expect, it } from "vitest";
import { SimulationRefused } from "../src/chain.js";
import { requireCurrentRegistry } from "../src/registry-check.js";

describe("requireCurrentRegistry", () => {
  it("passes when the registry answers bank_proof", async () => {
    const asked: string[] = [];
    await requireCurrentRegistry(async (method) => {
      asked.push(method);
      return undefined;
    });
    expect(asked).toEqual(["bank_proof"]);
  });

  it("refuses an older payline_registry and says to redeploy", async () => {
    await expect(
      requireCurrentRegistry(async () => {
        throw new SimulationRefused("HostError: trying to invoke non-existent contract function bank_proof");
      }),
    ).rejects.toThrow(/older payline_registry.*pnpm deploy:registry/);
  });

  it("passes other failures on unchanged", async () => {
    const down = new Error("RPC getAccount: connect ECONNREFUSED");
    await expect(
      requireCurrentRegistry(async () => {
        throw down;
      }),
    ).rejects.toBe(down);
  });
});
