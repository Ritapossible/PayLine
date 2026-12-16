import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";

const hex = "cd".repeat(32);
const base = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: "postgres://payline@127.0.0.1:5432/payline",
  PAYLINE_CONTRACT_ID: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP",
  USDC_ISSUER: Keypair.random().publicKey(),
  BANK_REF_SECRET: hex,
  SEP10_JWT_SECRET: hex,
  ANCHOR_SECRET: Keypair.random().secret(),
  SETTLER_SECRET: Keypair.random().secret(),
  SEP10_SIGNING_SECRET: Keypair.random().secret(),
});

describe("anchor config for a deployment", () => {
  it("listens on PORT when the host sets it, with ANCHOR_PORT winning", () => {
    expect(readConfig(base()).port).toBe(8787);
    expect(readConfig({ ...base(), PORT: "4100" }).port).toBe(4100);
    expect(readConfig({ ...base(), PORT: "4100", ANCHOR_PORT: "4200" }).port).toBe(4200);
    expect(() => readConfig({ ...base(), PORT: "0" })).toThrow(ConfigError);
  });

  it("takes its SEP-10 home domain from the public base URL", () => {
    const config = readConfig({ ...base(), ANCHOR_BASE_URL: "https://anchor.example.com/" });
    expect(config.baseUrl).toBe("https://anchor.example.com");
    expect(config.homeDomain).toBe("anchor.example.com");
  });

  it("commits private receipts only when PROOF_SECRET is set, long and its own", () => {
    expect(readConfig(base()).proofSecret).toBeUndefined();
    expect(readConfig({ ...base(), PROOF_SECRET: "ef".repeat(32) }).proofSecret).toBe("ef".repeat(32));
    expect(() => readConfig({ ...base(), PROOF_SECRET: "short" })).toThrow(/at least 32 bytes/);
    expect(() => readConfig({ ...base(), PROOF_SECRET: hex })).toThrow(/differ from BANK_REF_SECRET/);
  });

  it("refuses anything but testnet", () => {
    expect(() => readConfig({ ...base(), STELLAR_NETWORK: "public" })).toThrow(/testnet only/);
  });
});
