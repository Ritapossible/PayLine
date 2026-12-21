import { describe, expect, it } from "vitest";
import { ProverNotStarted, provedTransferRequest } from "@payline/bank-rail";
import { reclaimProver } from "../src/reclaim-prover.js";

class BuilderAuthorizationError extends Error {}
class InvalidParamError extends Error {}
class NetworkError extends Error {}

const request = provedTransferRequest({ source: { kind: "payout", payoutId: 7n }, amountKobo: 150000n, accountNumber: "0123456789", accountName: "ADA OKAFOR", bankCode: "058" });

function fakeModule(zkFetch: (url: string, options: unknown, secret: unknown) => Promise<unknown>) {
  const seen: { orgToken: string; retries: number }[] = [];
  class ReclaimClient {
    constructor(o: { orgToken: string; logs: boolean; retries: number }) {
      seen.push(o);
    }
    zkFetch = zkFetch;
  }
  return { seen, load: () => Promise.resolve({ ReclaimClient, BuilderAuthorizationError, InvalidParamError, NetworkError }) };
}

describe("reclaimProver", () => {
  it("makes one attempt through the attestor, with the account only in the secret options", async () => {
    let args: unknown[] = [];
    const m = fakeModule((...a) => {
      args = a;
      return Promise.resolve({ proof: true });
    });
    await expect(reclaimProver({ orgToken: "rorg_x", load: m.load })(request)).resolves.toEqual({ proof: true });
    expect(m.seen).toEqual([{ orgToken: "rorg_x", logs: false, retries: 1 }]);
    expect(args[0]).toBe("https://sandbox.nomba.com/v2/transfers/bank");
    expect(args[1]).toMatchObject({ method: "POST", useTee: false, body: request.body });
    expect(JSON.stringify(args[1])).not.toContain("0123456789");
    expect(args[2]).toMatchObject({ paramValues: { accountNumber: "0123456789", accountName: "ADA OKAFOR", bankCode: "058" } });
  });

  it("passes the bank's credentials only as secret headers", async () => {
    let args: unknown[] = [];
    const m = fakeModule((...a) => {
      args = a;
      return Promise.resolve({ proof: true });
    });
    const withAuth = provedTransferRequest({
      source: { kind: "payout", payoutId: 7n },
      amountKobo: 150000n,
      accountNumber: "0123456789",
      accountName: "ADA OKAFOR",
      bankCode: "058",
      secretHeaders: { Authorization: "Bearer jwt-1", accountId: "acct-1" },
    });
    await reclaimProver({ orgToken: "rorg_x", load: m.load })(withAuth);
    expect(args[2]).toMatchObject({ headers: { Authorization: "Bearer jwt-1", accountId: "acct-1" } });
    expect(JSON.stringify(args[1])).not.toMatch(/jwt-1|acct-1/);
  });

  it("says it never started when Reclaim refused before the bank was contacted", async () => {
    for (const error of [new BuilderAuthorizationError("quota exceeded"), new NetworkError("builder unreachable"), new InvalidParamError("bad")]) {
      const m = fakeModule(() => Promise.reject(error));
      await expect(reclaimProver({ orgToken: "rorg_x", load: m.load })(request)).rejects.toBeInstanceOf(ProverNotStarted);
    }
    await expect(reclaimProver({ orgToken: "rorg_x", load: () => Promise.reject(new Error("no module")) })(request)).rejects.toBeInstanceOf(ProverNotStarted);
  });

  it("passes on anything after that, and gives up on a proof that never comes", async () => {
    const failing = fakeModule(() => Promise.reject(new Error("Provider returned error 400")));
    await expect(reclaimProver({ orgToken: "rorg_x", load: failing.load })(request)).rejects.toThrow("Provider returned error 400");
    const hung = fakeModule(() => new Promise(() => undefined));
    const error = await reclaimProver({ orgToken: "rorg_x", load: hung.load, timeoutMs: 20 })(request).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ProverNotStarted);
    expect(String(error)).toMatch(/no proof after/);
  });
});
