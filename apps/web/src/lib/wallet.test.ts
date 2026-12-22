import { beforeEach, describe, expect, it, vi } from "vitest";

const albedo = { publicKey: vi.fn(), tx: vi.fn() };
vi.mock("@albedo-link/intent", () => ({ default: albedo }));
vi.mock("@stellar/freighter-api", () => ({ isConnected: vi.fn(), requestAccess: vi.fn(), signTransaction: vi.fn() }));

const { connectAlbedo, signWithAlbedo, signWithWallet, TESTNET_PASSPHRASE, WalletError } = await import("./wallet");
const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

describe("Albedo", () => {
  beforeEach(() => {
    albedo.publicKey.mockReset();
    albedo.tx.mockReset();
  });

  it("takes the account Albedo shares, and refuses anything that isn't a Stellar account", async () => {
    albedo.publicKey.mockResolvedValueOnce({ pubkey: G });
    await expect(connectAlbedo()).resolves.toBe(G);
    albedo.publicKey.mockResolvedValueOnce({ pubkey: "not-a-key" });
    await expect(connectAlbedo()).rejects.toBeInstanceOf(WalletError);
  });

  it("signs on testnet for the session's account, and never sends the transaction itself", async () => {
    albedo.tx.mockResolvedValueOnce({ signed_envelope_xdr: "signed" });
    await expect(signWithWallet("albedo", "xdr", TESTNET_PASSPHRASE, G)).resolves.toBe("signed");
    expect(albedo.tx).toHaveBeenCalledWith({ xdr: "xdr", network: "testnet", submit: false, pubkey: G });
  });

  it("refuses any network but testnet before Albedo opens", async () => {
    await expect(signWithAlbedo("xdr", "Public Global Stellar Network ; September 2015", G)).rejects.toThrow(/testnet only/);
    expect(albedo.tx).not.toHaveBeenCalled();
  });

  it("says plainly when the person declines in Albedo", async () => {
    albedo.tx.mockRejectedValueOnce({ message: "User rejected the request" });
    await expect(signWithAlbedo("xdr", TESTNET_PASSPHRASE, G)).rejects.toThrow("The request was declined in Albedo.");
  });
});
