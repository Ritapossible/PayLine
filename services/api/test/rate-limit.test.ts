import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate, SCHEMA, type Db } from "../src/db.js";
import { ipBucket, PgRateStore, RateLimiter } from "../src/rate-limit.js";
import { url } from "./helpers.js";

describe("ipBucket", () => {
  it("keeps IPv4 as is and buckets IPv6 by its /64", () => {
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("2001:db8:aa:bb::1")).toBe("2001:db8:aa:bb::/64");
    expect(ipBucket("2001:0db8:00aa:00bb:1:2:3:4")).toBe("2001:db8:aa:bb::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });
});

describe.skipIf(!url)("rate limits in Postgres", () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query(`drop schema if exists ${SCHEMA} cascade`);
    await migrate(db);
  });
  afterAll(() => db.end());

  it("shares one count between copies of the API", async () => {
    const now = () => 1_766_000_000_000;
    const a = new RateLimiter({ limits: { resolve: 3 }, store: new PgRateStore(db), now });
    const b = new RateLimiter({ limits: { resolve: 3 }, store: new PgRateStore(db), now });
    await a.hitIp("resolve", "198.51.100.9");
    await b.hitIp("resolve", "198.51.100.9");
    await a.hitIp("resolve", "198.51.100.9");
    await expect(b.hitIp("resolve", "198.51.100.9")).rejects.toMatchObject({ code: "rate_limited" });
    // The next window starts afresh, and the old one is pruned.
    const later = new RateLimiter({ limits: { resolve: 3 }, store: new PgRateStore(db), now: () => 1_766_000_000_000 + 180_000 });
    await later.hitIp("resolve", "198.51.100.9");
    await new Promise((r) => setTimeout(r, 50));
    const rows = await db.query<{ n: string }>("select count(*) as n from rate_limits where key = 'resolve:ip:198.51.100.9'");
    expect(rows.rows[0]?.n).toBe("1");
  });

  it("counts in memory when the database does not answer", async () => {
    const down = createDb("postgres://payline@127.0.0.1:1/none", { connectTimeoutMs: 300, onError: () => undefined });
    const warnings: string[] = [];
    const limiter = new RateLimiter({ limits: { resolve: 1 }, store: new PgRateStore(down, (m) => warnings.push(m)) });
    await limiter.hit("resolve", "x");
    await expect(limiter.hit("resolve", "x")).rejects.toMatchObject({ code: "rate_limited" });
    expect(warnings).toHaveLength(1);
    await down.end();
  });
});
