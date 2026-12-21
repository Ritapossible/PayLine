import { describe, expect, it } from "vitest";
import { BankRailError, NombaRail, koboToNairaNumber, mapStatus, nairaToKobo, type TransferRequest } from "../src/index.js";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

type Reply = { status: number; body: unknown } | Error;

/** A fetch that answers from a queue and records what it was sent. */
function fakeFetch(replies: Reply[]): { fetch: typeof globalThis.fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    seen.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const reply = replies.shift();
    if (!reply) return Promise.reject(new Error("no reply queued"));
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  return { fetch, seen };
}

const transfer: TransferRequest = {
  reference: "pl_payout_0001",
  amountKobo: 250_055n,
  bankCode: "058",
  accountNumber: "0554772814",
  accountName: "Elijah Amelia",
  narration: "Payline payout",
  senderName: "Payline",
};

// Shapes below are trimmed from real sandbox.nomba.com responses (15 Dec 2026).
const accepted = {
  code: "00",
  description: "SUCCESS",
  status: true,
  data: { id: "API-TRANSFER-613BB-b2584e54", status: "PENDING_BILLING", type: "transfer", amount: 2500.55 },
};

async function rejection(promise: Promise<unknown>): Promise<BankRailError> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof BankRailError)) throw new Error(`expected BankRailError, got ${String(error)}`);
  return error;
}

describe("NombaRail without credentials", () => {
  it("lists banks", async () => {
    const { fetch, seen } = fakeFetch([
      { status: 200, body: { code: "00", status: true, data: [{ name: "GTBank", code: "058", nipCode: "000013", logo: "x" }, { name: "Nombank", code: "090645" }] } },
    ]);
    const banks = await new NombaRail({ fetch }).listBanks();
    expect(banks).toEqual([{ code: "058", name: "GTBank", nipCode: "000013" }, { code: "090645", name: "Nombank" }]);
    expect(seen[0]?.url).toBe("https://sandbox.nomba.com/v1/transfers/banks");
    expect(seen[0]?.headers["Authorization"]).toBeUndefined();
  });

  it("resolves an account name", async () => {
    const { fetch, seen } = fakeFetch([{ status: 200, body: { code: "00", data: { accountName: " Elijah Amelia ", accountNumber: "0554772814" } } }]);
    const account = await new NombaRail({ fetch }).resolveAccount("058", "0554772814");
    expect(account).toEqual({ bankCode: "058", accountNumber: "0554772814", accountName: "Elijah Amelia" });
    expect(seen[0]?.body).toEqual({ accountNumber: "0554772814", bankCode: "058" });
  });

  it("refuses a lookup answered for another account", async () => {
    const { fetch } = fakeFetch([{ status: 200, body: { code: "00", data: { accountName: "X", accountNumber: "0000000001" } } }]);
    const error = await rejection(new NombaRail({ fetch }).resolveAccount("058", "0554772814"));
    expect(error.code).toBe("unexpected_response");
  });

  it("checks input before calling Nomba", async () => {
    const { fetch, seen } = fakeFetch([]);
    const rail = new NombaRail({ fetch });
    expect((await rejection(rail.resolveAccount("058", "055477281"))).code).toBe("invalid_request");
    expect((await rejection(rail.resolveAccount("GTB", "0554772814"))).code).toBe("invalid_request");
    expect((await rejection(rail.sendTransfer({ ...transfer, amountKobo: 0n }))).code).toBe("invalid_request");
    expect((await rejection(rail.sendTransfer({ ...transfer, reference: "bad ref!" }))).code).toBe("invalid_request");
    expect((await rejection(rail.sendTransfer({ ...transfer, accountName: " " }))).code).toBe("invalid_request");
    expect(seen).toHaveLength(0);
  });

  it("sends a transfer in naira major units and reports it pending", async () => {
    const { fetch, seen } = fakeFetch([{ status: 200, body: accepted }]);
    const result = await new NombaRail({ fetch }).sendTransfer(transfer);
    expect(seen[0]?.body).toEqual({
      amount: 2500.55,
      accountNumber: "0554772814",
      accountName: "Elijah Amelia",
      bankCode: "058",
      merchantTxRef: "pl_payout_0001",
      senderName: "Payline",
      narration: "Payline payout",
    });
    expect(result).toEqual({
      provider: "nomba",
      reference: "pl_payout_0001",
      providerId: "API-TRANSFER-613BB-b2584e54",
      state: "pending",
      providerStatus: "PENDING_BILLING",
      amountKobo: 250_055n,
    });
  });

  it("treats 201 PROCESSING as pending with no id", async () => {
    const { fetch } = fakeFetch([
      { status: 201, body: { code: "201", description: "PROCESSING", status: false, data: { id: null, status: "PENDING_BILLING" } } },
    ]);
    const result = await new NombaRail({ fetch }).sendTransfer(transfer);
    expect(result.state).toBe("pending");
    expect(result.providerId).toBeNull();
  });

  it("maps insufficient balance and duplicate references", async () => {
    const { fetch } = fakeFetch([
      { status: 400, body: { code: "400", description: "INSUFFICIENT_BALANCE", message: "Insufficient fund", status: false } },
      { status: 400, body: { code: "400", description: "Duplicate merchantTxRef", status: false } },
      { status: 400, body: { code: "400", description: "accountName must not be blank", status: false } },
    ]);
    const rail = new NombaRail({ fetch });
    expect((await rejection(rail.sendTransfer(transfer))).code).toBe("insufficient_balance");
    expect((await rejection(rail.sendTransfer(transfer))).code).toBe("duplicate_reference");
    const rejected = await rejection(rail.sendTransfer(transfer));
    expect(rejected.code).toBe("rejected");
    expect(rejected.details.httpStatus).toBe(400);
  });

  it("never reports a lost transfer as retryable", async () => {
    const { fetch } = fakeFetch([new TypeError("socket hang up"), { status: 502, body: {} }]);
    const rail = new NombaRail({ fetch });
    const lost = await rejection(rail.sendTransfer(transfer));
    expect(lost.code).toBe("outcome_unknown");
    expect(lost.retryable).toBe(false);
    expect((await rejection(rail.sendTransfer(transfer))).code).toBe("outcome_unknown");
  });

  it("marks read failures as retryable", async () => {
    const { fetch } = fakeFetch([{ status: 503, body: {} }]);
    const error = await rejection(new NombaRail({ fetch }).listBanks());
    expect(error.code).toBe("provider_unavailable");
    expect(error.retryable).toBe(true);
  });

  it("cannot check status without credentials", async () => {
    const rail = new NombaRail({ fetch: fakeFetch([]).fetch });
    expect(rail.canQueryStatus).toBe(false);
    expect((await rejection(rail.getTransfer("pl_payout_0001"))).code).toBe("not_supported");
  });
});

describe("NombaRail with credentials", () => {
  const credentials = { clientId: "client", clientSecret: "secret", accountId: "acct-1" };
  const token = (expiresAt: string) => ({ status: 200, body: { code: "00", data: { access_token: "jwt-1", refresh_token: "r", expiresAt } } });

  it("issues a token once and reuses it until near expiry", async () => {
    let now = Date.parse("2026-12-15T12:00:00Z");
    const { fetch, seen } = fakeFetch([
      token("2026-12-15T13:00:00Z"),
      { status: 200, body: { code: "00", data: [] } },
      { status: 200, body: { code: "00", data: [] } },
      token("2026-12-15T14:00:00Z"),
      { status: 200, body: { code: "00", data: [] } },
    ]);
    const rail = new NombaRail({ fetch, credentials, now: () => now });
    await rail.listBanks();
    await rail.listBanks();
    expect(seen.map((s) => s.url.replace("https://sandbox.nomba.com", ""))).toEqual([
      "/v1/auth/token/issue",
      "/v1/transfers/banks",
      "/v1/transfers/banks",
    ]);
    expect(seen[0]?.body).toEqual({ grant_type: "client_credentials", client_id: "client", client_secret: "secret" });
    expect(seen[1]?.headers["Authorization"]).toBe("Bearer jwt-1");
    expect(seen[1]?.headers["accountId"]).toBe("acct-1");

    now = Date.parse("2026-12-15T12:59:30Z"); // inside the refresh margin
    await rail.listBanks();
    expect(seen[3]?.url).toBe("https://sandbox.nomba.com/v1/auth/token/issue");
  });

  it("reports refused credentials as unauthorized", async () => {
    const { fetch } = fakeFetch([{ status: 401, body: { code: "401", description: "invalid client" } }]);
    const error = await rejection(new NombaRail({ fetch, credentials }).listBanks());
    expect(error.code).toBe("unauthorized");
  });

  it("gives the same credentials for a proved transfer to carry as secret headers", async () => {
    const { fetch } = fakeFetch([token("2030-01-01T00:00:00Z")]);
    expect(await new NombaRail({ fetch, credentials }).authHeaders()).toEqual({ Authorization: "Bearer jwt-1", accountId: credentials.accountId });
    expect(await new NombaRail({ fetch: fakeFetch([]).fetch }).authHeaders()).toEqual({});
  });

  it("checks a transfer's final state by reference", async () => {
    const { fetch, seen } = fakeFetch([
      token("2030-01-01T00:00:00Z"),
      { status: 200, body: { code: "00", data: { id: "API-TRANSFER-1", status: "REFUND", amount: 2500.55 } } },
    ]);
    const result = await new NombaRail({ fetch, credentials }).getTransfer("pl_payout_0001");
    expect(seen[1]?.url).toBe("https://sandbox.nomba.com/v1/transactions/accounts/single?merchantTxRef=pl_payout_0001");
    expect(result.state).toBe("refunded");
    expect(result.amountKobo).toBe(250_055n);
  });
});

describe("money and status helpers", () => {
  it("converts kobo to naira exactly", () => {
    expect(koboToNairaNumber(1n)).toBe(0.01);
    expect(koboToNairaNumber(250_055n)).toBe(2500.55);
    expect(koboToNairaNumber(10_000_000_000n)).toBe(100_000_000);
    expect(nairaToKobo(2500.55)).toBe(250_055n);
    expect(nairaToKobo("0.1")).toBe(10n);
    expect(() => nairaToKobo("-5")).toThrow(BankRailError);
  });

  it("maps Nomba statuses, defaulting unknown ones to pending", () => {
    expect(mapStatus("SUCCESS")).toBe("succeeded");
    expect(mapStatus("REFUND")).toBe("refunded");
    expect(mapStatus("REVERSED_BY_VENDOR")).toBe("refunded");
    expect(mapStatus("PAYMENT_FAILED")).toBe("failed");
    expect(mapStatus("CANCELLED")).toBe("failed");
    expect(mapStatus("PENDING_BILLING")).toBe("pending");
    expect(mapStatus("SOMETHING_NEW")).toBe("pending");
  });
});

describe("BankRailError.transferRefused", () => {
  it("lets only a plain refusal be refunded; a duplicate or a lost answer must be looked up", () => {
    for (const code of ["invalid_request", "rejected", "insufficient_balance", "unauthorized"] as const) expect(new BankRailError(code, "x").transferRefused).toBe(true);
    for (const code of ["duplicate_reference", "outcome_unknown", "unexpected_response", "provider_unavailable"] as const) {
      expect(new BankRailError(code, "x").transferRefused).toBe(false);
    }
  });
});
