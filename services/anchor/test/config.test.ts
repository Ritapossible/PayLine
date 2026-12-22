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
  ANCHOR_API_CLIENTS: Keypair.random().publicKey(),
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

  it("publishes the naira price only with both feed settings and a key of its own", () => {
    expect(readConfig(base()).rateFeed).toBeUndefined();
    const feed = { RATE_FEED_SECRET: Keypair.random().secret(), RATE_FEED_CONTRACT_ID: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP" };
    expect(readConfig({ ...base(), ...feed }).rateFeed).toMatchObject({ contractId: feed.RATE_FEED_CONTRACT_ID, intervalMs: 1_800_000 });
    expect(() => readConfig({ ...base(), RATE_FEED_SECRET: feed.RATE_FEED_SECRET })).toThrow(/both/);
    expect(() => readConfig({ ...base(), ...feed, RATE_FEED_CONTRACT_ID: "nope" })).toThrow(/contract address/);
    const env = base();
    expect(() => readConfig({ ...env, ...feed, RATE_FEED_SECRET: env["SETTLER_SECRET"] })).toThrow(/its own key/);
  });

  it("proves bank transfers only with both a Reclaim org token and the proof contract", () => {
    expect(readConfig(base()).bankProof).toBeUndefined();
    const proof = { RECLAIM_ORG_SECRET: "rorg_test_not_a_real_token", BANK_PROOF_CONTRACT_ID: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP" };
    expect(readConfig({ ...base(), ...proof }).bankProof).toEqual({ reclaimOrgToken: proof.RECLAIM_ORG_SECRET, contractId: proof.BANK_PROOF_CONTRACT_ID });
    expect(() => readConfig({ ...base(), RECLAIM_ORG_SECRET: proof.RECLAIM_ORG_SECRET })).toThrow(/both/);
    expect(() => readConfig({ ...base(), ...proof, RECLAIM_ORG_SECRET: "token" })).toThrow(/org token/);
    expect(() => readConfig({ ...base(), ...proof, BANK_PROOF_CONTRACT_ID: "nope" })).toThrow(/contract address/);
  });

  it("lets only the listed API accounts use Payline's private routes, and needs at least one", () => {
    const api = Keypair.random();
    expect(readConfig({ ...base(), ANCHOR_API_CLIENTS: ` ${api.publicKey()} , ${api.publicKey()}` }).apiClients).toEqual([api.publicKey(), api.publicKey()]);
    const none = base();
    delete none["ANCHOR_API_CLIENTS"];
    expect(() => readConfig(none)).toThrow(/ANCHOR_API_CLIENTS is not set/);
    // One .env for local development: the API's own key is used.
    expect(readConfig({ ...none, API_ANCHOR_CLIENT_SECRET: api.secret() }).apiClients).toEqual([api.publicKey()]);
    // Not on a host, where it must be listed.
    expect(() => readConfig({ ...none, API_ANCHOR_CLIENT_SECRET: api.secret(), RAILWAY_ENVIRONMENT: "production", ANCHOR_BASE_URL: "https://a.example.com" })).toThrow(
      /ANCHOR_API_CLIENTS is not set/,
    );
    expect(() => readConfig({ ...base(), ANCHOR_API_CLIENTS: "GNOTAKEY" })).toThrow(/not a G... public key/);
  });

  it("lets each API client make 3,000 bank-calling requests a minute unless told otherwise", () => {
    expect(readConfig(base()).apiClientPerMinute).toBe(3000);
    expect(readConfig({ ...base(), ANCHOR_API_CLIENT_PER_MINUTE: "5000" }).apiClientPerMinute).toBe(5000);
    expect(() => readConfig({ ...base(), ANCHOR_API_CLIENT_PER_MINUTE: "10" })).toThrow(ConfigError);
  });

  it("trusts forwarded addresses only as configured", () => {
    expect(readConfig(base()).trustProxy).toBe(false);
    expect(readConfig({ ...base(), ANCHOR_TRUST_PROXY: "1" }).trustProxy).toBe(1);
    expect(readConfig({ ...base(), ANCHOR_TRUST_PROXY: "10.0.0.0/8, 192.168.1.1" }).trustProxy).toEqual(["10.0.0.0/8", "192.168.1.1"]);
    expect(() => readConfig({ ...base(), ANCHOR_TRUST_PROXY: "0" })).toThrow(/hops/);
    expect(() => readConfig({ ...base(), ANCHOR_TRUST_PROXY: "everyone" })).toThrow(/ANCHOR_TRUST_PROXY/);
  });

  it("keeps unused quotes 30 days by default", () => {
    expect(readConfig(base()).retentionDays).toBe(30);
    expect(readConfig({ ...base(), ANCHOR_RETENTION_DAYS: "0" }).retentionDays).toBe(0);
  });

  it("needs its public URL on a host", () => {
    expect(() => readConfig({ ...base(), RAILWAY_ENVIRONMENT: "production" })).toThrow(/ANCHOR_BASE_URL is not set/);
    expect(() => readConfig({ ...base(), NODE_ENV: "production" })).toThrow(/ANCHOR_BASE_URL is not set/);
    expect(readConfig({ ...base(), RAILWAY_ENVIRONMENT: "production", ANCHOR_BASE_URL: "https://anchor.example.com" }).homeDomain).toBe("anchor.example.com");
  });

  it("assumes sandbox transfers paid only without bank credentials, and on a public URL only when told to", () => {
    const assume = { SANDBOX_ASSUME_PAID_AFTER_SECONDS: "60" };
    expect(readConfig({ ...base(), ...assume }).sandboxAssumePaidAfterSeconds).toBe(60);
    const nomba = { NOMBA_CLIENT_ID: "id", NOMBA_CLIENT_SECRET: "secret", NOMBA_ACCOUNT_ID: "acct" };
    expect(() => readConfig({ ...base(), ...assume, ...nomba })).toThrow(/must be 0 when Nomba credentials are set/);
    const pub = { ANCHOR_BASE_URL: "https://anchor.example.com" };
    expect(() => readConfig({ ...base(), ...assume, ...pub })).toThrow(/ANCHOR_ALLOW_SANDBOX_ASSUME_PAID=true/);
    expect(readConfig({ ...base(), ...assume, ...pub, ANCHOR_ALLOW_SANDBOX_ASSUME_PAID: "true" }).sandboxAssumePaidAfterSeconds).toBe(60);
  });

  it("needs a different key for each job", () => {
    const env = base();
    expect(() => readConfig({ ...env, SETTLER_SECRET: env["ANCHOR_SECRET"] })).toThrow(/ANCHOR_SECRET and SETTLER_SECRET must be different/);
    expect(() => readConfig({ ...env, SEP10_SIGNING_SECRET: env["SETTLER_SECRET"] })).toThrow(/SETTLER_SECRET and SEP10_SIGNING_SECRET must be different/);
  });

  it("refuses anything but testnet", () => {
    expect(() => readConfig({ ...base(), STELLAR_NETWORK: "public" })).toThrow(/testnet only/);
  });
});
