import { describe, expect, it } from "vitest";
import { isId, newId } from "../src/ids.js";

describe("newId", () => {
  it("has the prefix, 26 Crockford characters, and sorts by time", () => {
    const a = newId("po", 1_765_000_000_000);
    const b = newId("po", 1_765_000_000_001);
    expect(a).toMatch(/^po_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
    expect(isId("po", a)).toBe(true);
    expect(isId("qt", a)).toBe(false);
  });

  it("is unguessable: two ids in the same millisecond differ", () => {
    expect(newId("key", 5)).not.toBe(newId("key", 5));
  });

  it("refuses prefixes that are not short lowercase words", () => {
    expect(() => newId("PO")).toThrow();
    expect(() => newId("p")).toThrow();
    expect(() => newId("po_x")).toThrow();
  });
});
