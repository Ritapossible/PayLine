import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  BankRailError,
  NOMBA_RESPONSE_REGEX,
  NOMBA_TRANSFER_ENDPOINT,
  ProverNotStarted,
  ProvingRail,
  nairaTextToKobo,
  provedReference,
  provedTransferRequest,
  transferClaimFromProof,
  type BankRail,
  type ReclaimProof,
  type TransferRequest,
  type TransferProver,
  type TransferResult,
} from "../src/index.js";

// A real proof: zkFetch of a Nomba sandbox transfer for Payout(900001),
// ₦1,500, signed by Reclaim's attestor on 21 Dec 2026. The contract test
// (payline_bank_proof/src/test.rs) checks the same proof on chain.
const REAL = JSON.parse(readFileSync(new URL("./fixtures/reclaim-nomba-accepted.json", import.meta.url), "utf8")) as ReclaimProof;
const SOURCE = { kind: "payout", payoutId: 900001n } as const;

const request = (over: Partial<TransferRequest> = {}): TransferRequest => ({
  reference: "pl-po-900001",
  amountKobo: 150000n,
  bankCode: "058",
  accountNumber: "0554772814",
  accountName: "Noah Sophia",
  narration: "Payline po_1",
  senderName: "Payline",
  proofSource: SOURCE,
  ...over,
});

function plainRail(): BankRail & { sendTransfer: ReturnType<typeof vi.fn> } {
  const result: TransferResult = { provider: "nomba", reference: "x", providerId: "API-TRANSFER-plain", state: "pending", providerStatus: "PENDING_BILLING", amountKobo: 150000n };
  return {
    provider: "nomba",
    canQueryStatus: false,
    listBanks: vi.fn(),
    resolveAccount: vi.fn(),
    getTransfer: vi.fn(),
    sendTransfer: vi.fn(async () => result),
  } as unknown as BankRail & { sendTransfer: ReturnType<typeof vi.fn> };
}

describe("bank proof request", () => {
  it("is exactly the request the real proof describes", () => {
    const r = provedTransferRequest({ source: SOURCE, amountKobo: 150000n, accountNumber: "0554772814", accountName: "Noah Sophia", bankCode: "058" });
    const params = JSON.parse(REAL.claimData.parameters) as { body: string; url: string; method: string; responseMatches: { type: string; value: string }[] };
    expect(r.body).toBe(params.body);
    expect(r.url).toBe(params.url);
    expect(r.url).toBe(NOMBA_TRANSFER_ENDPOINT);
    expect(r.method).toBe(params.method);
    expect(params.responseMatches).toEqual([{ type: "regex", value: NOMBA_RESPONSE_REGEX }]);
    expect(JSON.parse(REAL.claimData.context).contextMessage).toBe(r.context.contextMessage);
  });

  it("keeps the account out of everything public", () => {
    const r = provedTransferRequest({ source: SOURCE, amountKobo: 150000n, accountNumber: "0554772814", accountName: "Noah Sophia", bankCode: "058" });
    const pub = JSON.stringify({ url: r.url, body: r.body, headers: r.headers, context: r.context });
    expect(pub).not.toContain("0554772814");
    expect(pub).not.toContain("Noah Sophia");
    expect(REAL.claimData.parameters + REAL.claimData.context).not.toContain("0554772814");
  });

  it("derives references the contract derives", () => {
    expect(provedReference(SOURCE)).toBe("pl-po-900001");
    expect(provedReference({ kind: "payroll", runId: 1797850827991n, payeeId: 3 })).toBe("pl-pr-1797850827991-3");
  });

  it("parses naira text to kobo", () => {
    expect(nairaTextToKobo("1500")).toBe(150000n);
    expect(nairaTextToKobo("1500.5")).toBe(150050n);
    expect(nairaTextToKobo("4838.83")).toBe(483883n);
    expect(() => nairaTextToKobo("1500.")).toThrow();
    expect(() => nairaTextToKobo("1.234")).toThrow();
  });
});

describe("transferClaimFromProof", () => {
  it("reads the claim the contract checks", () => {
    const c = transferClaimFromProof(REAL, { reference: "pl-po-900001", amountKobo: 150000n });
    expect(c).toMatchObject({
      code: "00",
      description: "SUCCESS",
      accepted: { amount: "1500", status: "PENDING_BILLING", transferId: "API-TRANSFER-613BB-56fd9c42-e9ee-4593-99bd-65599cdd2731" },
      owner: "0x17f3f0b9379d27e44018b3fea51092d13cf465ff",
      timestampS: 1797854364,
      epoch: 1,
    });
    expect(c.signature).toMatch(/^0x[0-9a-f]{130}$/);
  });

  it("refuses a proof for another transfer", () => {
    expect(() => transferClaimFromProof(REAL, { reference: "pl-po-900002", amountKobo: 150000n })).toThrow(/another reference/);
    expect(() => transferClaimFromProof(REAL, { reference: "pl-po-900001", amountKobo: 150001n })).toThrow(/another amount/);
    expect(() => transferClaimFromProof(REAL, { reference: "pl-po-900001", amountKobo: 150000n, endpoint: "https://api.nomba.com/v2/transfers/bank" })).toThrow(/another endpoint/);
  });
});

describe("ProvingRail", () => {
  it("sends a proved transfer and reads the result from the proof", async () => {
    const inner = plainRail();
    const prove = vi.fn<TransferProver>(async () => REAL);
    const result = await new ProvingRail(inner, prove).sendTransfer(request());
    expect(result).toMatchObject({ providerId: "API-TRANSFER-613BB-56fd9c42-e9ee-4593-99bd-65599cdd2731", state: "pending", providerStatus: "PENDING_BILLING", amountKobo: 150000n });
    expect(result.proof).toBe(REAL);
    expect(inner.sendTransfer).not.toHaveBeenCalled();
    expect(prove.mock.calls[0]?.[0]?.secret.paramValues).toEqual({ accountNumber: "0554772814", accountName: "Noah Sophia", bankCode: "058" });
  });

  it("sends the rail's credentials as secret headers, so the transfer lands where its status is read", async () => {
    const inner = Object.assign(plainRail(), { authHeaders: vi.fn(async () => ({ Authorization: "Bearer jwt-1", accountId: "acct-1" })) });
    const prove = vi.fn<TransferProver>(async () => REAL);
    await new ProvingRail(inner, prove).sendTransfer(request());
    const sent = prove.mock.calls[0]?.[0];
    expect(sent?.secret.headers).toEqual({ Authorization: "Bearer jwt-1", accountId: "acct-1" });
    // Nothing secret in the public part of the request, which ends up in the claim.
    expect(JSON.stringify({ url: sent?.url, body: sent?.body, headers: sent?.headers, context: sent?.context })).not.toMatch(/jwt-1|acct-1/);

    // Without credentials there are no secret headers at all.
    const bare = vi.fn<TransferProver>(async () => REAL);
    await new ProvingRail(plainRail(), bare).sendTransfer(request());
    expect(bare.mock.calls[0]?.[0]?.secret.headers).toBeUndefined();

    // No token, no transfer: nothing was sent, so it can be tried again.
    const failing = Object.assign(plainRail(), { authHeaders: vi.fn(async () => Promise.reject(new TypeError("fetch failed"))) });
    const never = vi.fn<TransferProver>();
    await expect(new ProvingRail(failing, never).sendTransfer(request())).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(never).not.toHaveBeenCalled();
  });

  it("leaves transfers without a receipt to the plain rail", async () => {
    const inner = plainRail();
    const prove = vi.fn();
    await new ProvingRail(inner, prove).sendTransfer(request({ proofSource: undefined as never, reference: "po_1" }));
    expect(prove).not.toHaveBeenCalled();
    expect(inner.sendTransfer).toHaveBeenCalledOnce();
  });

  it("falls back to the plain rail only when the prover never started", async () => {
    const inner = plainRail();
    const result = await new ProvingRail(inner, async () => {
      throw new ProverNotStarted("quota used up");
    }).sendTransfer(request());
    expect(inner.sendTransfer).toHaveBeenCalledOnce();
    expect(result.proof).toBeUndefined();
  });

  it("treats a bank refusal as refused and anything else as unknown, never resending", async () => {
    const inner = plainRail();
    const refused = new ProvingRail(inner, async () => {
      throw new Error("Provider returned error 400");
    });
    await expect(refused.sendTransfer(request())).rejects.toMatchObject({ code: "rejected", details: { httpStatus: 400 } });

    const lost = new ProvingRail(inner, async () => {
      throw new Error("socket hang up");
    });
    await expect(lost.sendTransfer(request())).rejects.toMatchObject({ code: "outcome_unknown" });

    const server = new ProvingRail(inner, async () => {
      throw new Error("Provider returned error 502");
    });
    await expect(server.sendTransfer(request())).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(inner.sendTransfer).not.toHaveBeenCalled();
  });

  it("refuses a proof that does not match the transfer, as an unknown outcome", async () => {
    const rail = new ProvingRail(plainRail(), async () => REAL);
    await expect(rail.sendTransfer(request({ amountKobo: 150100n }))).rejects.toMatchObject({ code: "outcome_unknown" });
  });

  it("requires the derived reference", async () => {
    const rail = new ProvingRail(plainRail(), async () => REAL);
    const error = await rail.sendTransfer(request({ reference: "po_1" })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BankRailError);
    expect((error as BankRailError).code).toBe("invalid_request");
  });
});
