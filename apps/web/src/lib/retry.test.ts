import { describe, expect, it } from "vitest";
import { MAX_TIMEOUT_MS, msUntil, refreshDelay } from "./retry";

describe("refreshDelay", () => {
  it("backs off and caps at 30 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(refreshDelay)).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });
});

describe("msUntil", () => {
  it("is never negative and never more than setTimeout takes", () => {
    expect(msUntil(1_000, 5_000)).toBe(0);
    expect(msUntil(5_000, 1_000)).toBe(4_000);
    expect(msUntil(Number.MAX_SAFE_INTEGER, 0)).toBe(MAX_TIMEOUT_MS);
  });
});
