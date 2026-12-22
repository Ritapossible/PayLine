import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitWithTimeout } from "./privy-config";

describe("waiting for email and Google sign-in to load", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves as soon as Privy is ready", async () => {
    const queue: { resolve(v: string): void; reject(e: Error): void }[] = [];
    const waiting = waitWithTimeout(queue, 20_000);
    queue.splice(0).forEach((w) => w.resolve("api"));
    await expect(waiting).resolves.toBe("api");
  });

  it("stops spinning with a message after the timeout, and leaves the queue", async () => {
    const queue: { resolve(v: string): void; reject(e: Error): void }[] = [];
    const waiting = waitWithTimeout(queue, 20_000);
    const check = expect(waiting).rejects.toThrow(/didn't load.*VPN/);
    await vi.advanceTimersByTimeAsync(20_000);
    await check;
    expect(queue).toHaveLength(0);
  });
});
