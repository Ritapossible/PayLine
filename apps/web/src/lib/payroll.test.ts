import { describe, expect, it } from "vitest";
import { lastPaidAmounts } from "./payroll";
import type { PayrollRun } from "./types";

function run(status: PayrollRun["status"], legs: [number, string][]): PayrollRun {
  return { status, legs: legs.map(([payee_id, gross_usdc]) => ({ payee_id, gross_usdc })) } as unknown as PayrollRun;
}

describe("lastPaidAmounts", () => {
  it("skips expired and failed previews and keeps every decimal", () => {
    const runs = [run("expired", [[1, "999.0000000"]]), run("failed", [[1, "5.0000000"]]), run("completed", [[1, "1234.5678901"], [2, "10.0000001"]])];
    expect(lastPaidAmounts(runs)).toEqual({ 1: "1234.5678901", 2: "10.0000001" });
  });

  it("counts a partly paid run and returns null when nothing has paid", () => {
    expect(lastPaidAmounts([run("partial", [[3, "1.5000000"]])])).toEqual({ 3: "1.5000000" });
    expect(lastPaidAmounts([run("awaiting_signature", [[1, "1"]]), run("expired", [[1, "1"]])])).toBeNull();
    expect(lastPaidAmounts([])).toBeNull();
  });
});
