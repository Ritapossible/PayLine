import { describe, expect, it } from "vitest";
import { sandboxAssumedPaid } from "../src/sandbox.js";

const sent = new Date("2026-12-16T10:00:00Z");
const row = { bankTransferId: "NOMBA-1", bankStatus: "PENDING", updatedAt: sent };
const base = { provider: "nomba", reference: "po_1", amountKobo: 150_000n, unsureStatuses: ["sending", "unknown"] };
const at = (seconds: number) => new Date(sent.getTime() + seconds * 1000);

describe("sandbox assumed paid", () => {
  it("is off unless set", () => {
    expect(sandboxAssumedPaid(row, { ...base, afterMs: undefined, now: at(99_999) })).toBeNull();
    expect(sandboxAssumedPaid(row, { ...base, afterMs: 0, now: at(99_999) })).toBeNull();
  });

  it("needs a transfer the provider accepted, with a known answer, that has waited long enough", () => {
    expect(sandboxAssumedPaid(row, { ...base, afterMs: 120_000, now: at(119) })).toBeNull();
    expect(sandboxAssumedPaid({ ...row, bankTransferId: null }, { ...base, afterMs: 120_000, now: at(500) })).toBeNull();
    expect(sandboxAssumedPaid({ ...row, bankStatus: "unknown" }, { ...base, afterMs: 120_000, now: at(500) })).toBeNull();
    expect(sandboxAssumedPaid({ ...row, bankStatus: "sending" }, { ...base, afterMs: 120_000, now: at(500) })).toBeNull();
  });

  it("marks the result as assumed, never as the bank's own confirmation", () => {
    expect(sandboxAssumedPaid(row, { ...base, afterMs: 120_000, now: at(120) })).toEqual({
      provider: "nomba",
      reference: "po_1",
      providerId: "sandbox-assumed-NOMBA-1",
      state: "succeeded",
      providerStatus: "sandbox_assumed_paid",
      amountKobo: 150_000n,
    });
  });
});
