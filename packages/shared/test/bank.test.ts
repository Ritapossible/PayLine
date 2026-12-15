import { describe, expect, it } from "vitest";
import { BankRefError, bankRef, maskAccount } from "../src/bank.js";

const KEY = "k".repeat(32);

describe("bankRef", () => {
  it("is stable for the same account and differs across accounts and keys", () => {
    const a = bankRef(KEY, "058", "0123456789");
    expect(a).toHaveLength(32);
    expect(bankRef(KEY, "058", "0123456789").equals(a)).toBe(true);
    expect(bankRef(KEY, "058", "0123456788").equals(a)).toBe(false);
    expect(bankRef(KEY, "044", "0123456789").equals(a)).toBe(false);
    expect(bankRef("j".repeat(32), "058", "0123456789").equals(a)).toBe(false);
  });

  it("rejects short keys and malformed accounts", () => {
    expect(() => bankRef("short", "058", "0123456789")).toThrow(BankRefError);
    expect(() => bankRef(KEY, "058", "12345")).toThrow(BankRefError);
    expect(() => bankRef(KEY, "05 8", "0123456789")).toThrow(BankRefError);
  });
});

describe("maskAccount", () => {
  it("keeps the last four digits", () => {
    expect(maskAccount("0123456789")).toBe("******6789");
    expect(maskAccount("123")).toBe("****");
  });
});
