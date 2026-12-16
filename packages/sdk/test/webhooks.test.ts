import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WebhookSignatureError, verifyWebhook } from "../src/index.js";

const secret = "whsec_test_0123456789abcdef";
const body = JSON.stringify({ id: "evt_1", type: "payout.paid", created_at: "2026-12-16T10:00:00Z", sequence: 3, network: "testnet", data: { payout: { id: "po_1" } } });
const now = 1_797_000_000;
const sign = (t: number, b: string, s = secret) => `t=${t},v1=${createHmac("sha256", s).update(`${t}.${b}`).digest("hex")}`;

describe("verifyWebhook", () => {
  it("returns the event for a good signature, from a string or raw bytes", async () => {
    const event = await verifyWebhook({ secret, signature: sign(now, body), body, now });
    expect(event.id).toBe("evt_1");
    expect(event.type).toBe("payout.paid");
    const fromBytes = await verifyWebhook({ secret, signature: sign(now, body), body: new TextEncoder().encode(body), now: now + 299 });
    expect(fromBytes.sequence).toBe(3);
  });

  it("refuses a changed body, a wrong secret and a missing or malformed header", async () => {
    const cases: [string | undefined, string][] = [
      [sign(now, body), body.replace("payout.paid", "payout.refunded")],
      [sign(now, body, "another secret"), body],
      [undefined, body],
      ["v1=abc", body],
      [`t=${now},v1=${"0".repeat(63)}`, body],
      [`t=${now}`, body],
    ];
    for (const [signature, b] of cases) {
      await expect(verifyWebhook({ secret, signature, body: b, now })).rejects.toBeInstanceOf(WebhookSignatureError);
    }
  });

  it("refuses a delivery older or newer than the tolerance", async () => {
    await expect(verifyWebhook({ secret, signature: sign(now - 301, body), body, now })).rejects.toThrow(/tolerance/);
    await expect(verifyWebhook({ secret, signature: sign(now + 301, body), body, now })).rejects.toThrow(/tolerance/);
    await expect(verifyWebhook({ secret, signature: sign(now - 900, body), body, now, toleranceSeconds: 1000 })).resolves.toMatchObject({ id: "evt_1" });
  });
});
