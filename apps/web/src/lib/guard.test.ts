import { describe, expect, it } from "vitest";
import { guardRejections } from "./guard";

class Source {
  readonly mode = "live";
  n = 1;
  ok = async () => this.n;
  denied = async () => {
    throw Object.assign(new Error("expired"), { status: 401 });
  };
  broken = async () => {
    throw new Error("offline");
  };
  sync() {
    return this.n + 1;
  }
}

describe("guardRejections", () => {
  const is401 = (e: unknown) => (e as { status?: number }).status === 401;

  it("reports a matching rejection and still rethrows it", async () => {
    let calls = 0;
    const s = guardRejections(new Source(), is401, () => calls++);
    await expect(s.denied()).rejects.toThrow("expired");
    expect(calls).toBe(1);
  });

  it("leaves other answers and errors alone", async () => {
    let calls = 0;
    const s = guardRejections(new Source(), is401, () => calls++);
    expect(await s.ok()).toBe(1);
    await expect(s.broken()).rejects.toThrow("offline");
    expect(s.sync()).toBe(2);
    expect(s.mode).toBe("live");
    expect(calls).toBe(0);
  });
});
