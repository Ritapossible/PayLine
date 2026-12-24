import { afterEach, describe, expect, it, vi } from "vitest";
import { TESTNET_USDC_ISSUER, accountReadiness, fundWithFriendbot, paymentRefusal } from "./pay";

describe("paymentRefusal", () => {
  it("says plainly why Stellar refused a payout payment", () => {
    expect(paymentRefusal({ transaction: "tx_failed", operations: ["op_underfunded"] })).toMatch(/doesn't hold enough USDC/);
    expect(paymentRefusal({ transaction: "tx_failed", operations: ["op_src_no_trust"] })).toMatch(/USDC trustline/);
    expect(paymentRefusal({ transaction: "tx_insufficient_balance" })).toMatch(/XLM for the network fee/);
    expect(paymentRefusal({ transaction: "tx_bad_seq" })).toMatch(/Try again/);
    expect(paymentRefusal({ transaction: "tx_failed", operations: ["op_no_destination"] })).toBe("Stellar refused the payment (op_no_destination). Nothing was sent.");
    expect(paymentRefusal(undefined)).toMatch(/unknown reason/);
  });
});

describe("wallet setup", () => {
  const G = "GBK3QHA4IH2HMVXM5DDN3PZIZJGWQDDEJ6IO2PTD52N2SRSPP2DGI5MN";
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));

  it("reads whether an account is on testnet and can hold USDC", async () => {
    answer(404, { status: 404 });
    expect(await accountReadiness(G)).toEqual({ exists: false, usdcTrustline: false });
    answer(200, { balances: [{ asset_type: "native" }] });
    expect(await accountReadiness(G)).toEqual({ exists: true, usdcTrustline: false });
    answer(200, { balances: [{ asset_type: "native" }, { asset_code: "USDC", asset_issuer: TESTNET_USDC_ISSUER }] });
    expect(await accountReadiness(G)).toEqual({ exists: true, usdcTrustline: true });
    // USDC from any other issuer is not Circle's testnet USDC.
    answer(200, { balances: [{ asset_code: "USDC", asset_issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" }] });
    expect((await accountReadiness(G)).usdcTrustline).toBe(false);
  });

  it("treats an account friendbot already funded as done, and says when friendbot is down", async () => {
    answer(200, {});
    await expect(fundWithFriendbot(G)).resolves.toBeUndefined();
    answer(400, { detail: "createAccountAlreadyExist" });
    await expect(fundWithFriendbot(G)).resolves.toBeUndefined();
    answer(502, "<!DOCTYPE html>");
    await expect(fundWithFriendbot(G)).rejects.toThrow(/Try again in a minute/);
    await expect(fundWithFriendbot("CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL")).rejects.toThrow(/G…/);
  });
});
