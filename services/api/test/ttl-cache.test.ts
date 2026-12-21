import { describe, expect, it } from "vitest";
import { TtlCache } from "../src/ttl-cache.js";

describe("TtlCache", () => {
  it("keeps a value for its time to live, then forgets it", () => {
    let now = 1_000;
    const cache = new TtlCache<string>({ ttlMs: 30_000, now: () => now });
    cache.set("po_1", "receipt");
    now += 29_999;
    expect(cache.get("po_1")).toBe("receipt");
    now += 1;
    expect(cache.get("po_1")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("drops the oldest entry once full", () => {
    const cache = new TtlCache<number>({ ttlMs: 60_000, maxEntries: 2 });
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    expect(cache.get("a")).toBeUndefined();
    expect([cache.get("b"), cache.get("c")]).toEqual([2, 3]);
  });
});
