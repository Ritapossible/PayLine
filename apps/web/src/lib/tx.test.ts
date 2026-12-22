import { describe, expect, it } from "vitest";
import { pollDelay, StillWaitingError, txFailureMessage, txOutcome, waitForTransaction } from "./tx";
import type { PreparedTransaction } from "./types";

function tx(status: PreparedTransaction["status"], extra: Partial<PreparedTransaction> = {}): PreparedTransaction {
  return {
    id: "tx_1",
    kind: "set_destination",
    status,
    source: "GABC",
    sign_with: "transaction",
    hash: "h",
    xdr: "AAAA",
    network_passphrase: "Test SDF Network ; September 2015",
    max_time: "2026-12-21T00:00:00Z",
    ledger: null,
    url: null,
    error: null,
    error_code: null,
    payee_id: null,
    payroll_run_id: null,
    chunk: null,
    ...extra,
  } as PreparedTransaction;
}

describe("txOutcome", () => {
  it("counts only succeeded as success", () => {
    expect(txOutcome(tx("succeeded"))).toBe("succeeded");
    expect(txOutcome(tx("failed"))).toBe("failed");
    expect(txOutcome(tx("expired"))).toBe("failed");
    expect(txOutcome(tx("prepared"))).toBe("failed");
    expect(txOutcome(tx("pending"))).toBe("waiting");
    expect(txOutcome(tx("submitting"))).toBe("waiting");
  });
});

describe("txFailureMessage", () => {
  it("explains the owner-only refusal", () => {
    expect(txFailureMessage(tx("failed", { error_code: "rejected", error: "auth" }))).toMatch(/only accepts a change signed by the account it belongs to/);
    expect(txFailureMessage(tx("failed", { error_code: "network_fee_too_high", error: "fee" }))).toMatch(/storage fees are unusually high/);
  });
  it("maps known codes and keeps unknown contract errors", () => {
    expect(txFailureMessage(tx("failed", { error_code: "treasury_short" }))).toMatch(/enough USDC/);
    expect(txFailureMessage(tx("failed", { error_code: "contract_error_42", error: "boom" }))).toBe("The contract refused the transaction (error 42). boom");
    expect(txFailureMessage(tx("failed", { error: "tx_bad_seq" }))).toBe("The transaction failed: tx_bad_seq");
    expect(txFailureMessage(tx("expired"))).toMatch(/time window/);
  });
});

describe("waitForTransaction", () => {
  it("backs off 1s, 2s, 4s, then 8s", () => {
    expect([0, 1, 2, 3, 4, 9].map(pollDelay)).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
  });

  it("polls a pending transaction until it is final, riding out failed reads", async () => {
    const answers: (PreparedTransaction | Error)[] = [tx("pending"), new Error("offline"), tx("succeeded", { ledger: 7 })];
    const slept: number[] = [];
    const done = await waitForTransaction(
      async () => {
        const next = answers.shift();
        if (!next || next instanceof Error) throw next ?? new Error("no more answers");
        return next;
      },
      tx("submitting"),
      { sleep: async (ms) => void slept.push(ms) },
    );
    expect(done.status).toBe("succeeded");
    expect(slept).toEqual([1000, 2000, 4000]);
  });

  it("returns a final transaction without reading", async () => {
    const done = await waitForTransaction(() => Promise.reject(new Error("no")), tx("failed"));
    expect(done.status).toBe("failed");
  });

  it("gives up after the time limit", async () => {
    let t = 0;
    const waiting = waitForTransaction(async () => tx("pending"), tx("pending"), {
      maxMs: 10_000,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    await expect(waiting).rejects.toBeInstanceOf(StillWaitingError);
  });
});
