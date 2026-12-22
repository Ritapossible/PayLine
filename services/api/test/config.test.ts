import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Fastify from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ConfigError, parseTrustProxy, readConfig, readPasskeyConfig } from "../src/config.js";
import { fastifyTrustProxy } from "../src/server.js";

const root = resolve(import.meta.dirname, "../../..");
const hex = "ab".repeat(32);
const base = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: "postgres://payline@127.0.0.1:5432/payline",
  API_SEP10_SIGNING_SECRET: Keypair.random().secret(),
  API_SESSION_SECRET: hex,
  API_ANCHOR_CLIENT_SECRET: Keypair.random().secret(),
  PAYLINE_CONTRACT_ID: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP",
  USDC_ISSUER: Keypair.random().publicKey(),
  API_ACCOUNT_REF_SECRET: hex,
  API_WEBHOOK_SECRET: hex,
});

describe("API config for a deployment", () => {
  it("listens on PORT when the host sets it, with API_PORT winning", () => {
    expect(readConfig(base()).port).toBe(8788);
    expect(readConfig({ ...base(), PORT: "4100" }).port).toBe(4100);
    expect(readConfig({ ...base(), PORT: "4100", API_PORT: "4200" }).port).toBe(4200);
    expect(() => readConfig({ ...base(), PORT: "not-a-port" })).toThrow(ConfigError);
  });

  it("on a host, requires API_BASE_URL and ANCHOR_URL instead of defaulting to localhost", () => {
    const hosted = { ...base(), API_BASE_URL: "https://api.payline.test", ANCHOR_URL: "https://anchor.payline.test" };
    for (const flag of [{ NODE_ENV: "production" }, { RAILWAY_ENVIRONMENT: "production" }]) {
      expect(readConfig({ ...hosted, ...flag }).anchorUrl).toBe("https://anchor.payline.test");
      expect(() => readConfig({ ...hosted, ...flag, API_BASE_URL: "" })).toThrow(/API_BASE_URL is not set/);
      expect(() => readConfig({ ...hosted, ...flag, ANCHOR_URL: " " })).toThrow(/ANCHOR_URL is not set/);
    }
    // Locally the defaults still apply.
    expect(readConfig(base())).toMatchObject({ baseUrl: "http://localhost:8788", anchorUrl: "http://localhost:8787" });
  });

  it("reads the database timeouts, with defaults", () => {
    expect(readConfig(base())).toMatchObject({ dbConnectTimeoutMs: 10_000, dbStatementTimeoutMs: 30_000 });
    expect(readConfig({ ...base(), DATABASE_STATEMENT_TIMEOUT_MS: "5000", DATABASE_CONNECT_TIMEOUT_MS: "2000" })).toMatchObject({
      dbConnectTimeoutMs: 2_000,
      dbStatementTimeoutMs: 5_000,
    });
    expect(() => readConfig({ ...base(), DATABASE_STATEMENT_TIMEOUT_MS: "0" })).toThrow(ConfigError);
    expect(() => readConfig({ ...base(), DATABASE_CONNECT_TIMEOUT_MS: "soon" })).toThrow(ConfigError);
  });

  it("caps unpaid x402 requests at 300 a minute across callers unless told otherwise", () => {
    expect(readConfig(base()).keylessQuotesPerMinute).toBe(300);
    expect(readConfig({ ...base(), API_KEYLESS_QUOTES_PER_MINUTE: "50" }).keylessQuotesPerMinute).toBe(50);
    expect(() => readConfig({ ...base(), API_KEYLESS_QUOTES_PER_MINUTE: "0" })).toThrow(ConfigError);
    expect(() => readConfig({ ...base(), API_KEYLESS_QUOTES_PER_MINUTE: "lots" })).toThrow(ConfigError);
  });

  it("exits a worker stuck in one pass for 600 seconds unless told otherwise", () => {
    expect(readConfig(base()).workerStaleMs).toBe(600_000);
    expect(readConfig({ ...base(), API_WORKER_STALE_SECONDS: "120" }).workerStaleMs).toBe(120_000);
    expect(() => readConfig({ ...base(), API_WORKER_STALE_SECONDS: "5" })).toThrow(ConfigError);
  });

  it("refuses anything but testnet", () => {
    expect(() => readConfig({ ...base(), STELLAR_NETWORK: "public" })).toThrow(/testnet only/);
  });

  it("turns CCTP funding on only with a relayer key, and never at Circle's mainnet", () => {
    expect(readConfig(base()).cctp).toBeUndefined();
    const relayer = Keypair.random();
    const on = readConfig({ ...base(), CCTP_RELAYER_SECRET: relayer.secret() }).cctp;
    expect(on?.relayer.publicKey()).toBe(relayer.publicKey());
    expect(on).toMatchObject({ irisUrl: "https://iris-api-sandbox.circle.com", maxFeeUnits: 500n, minFinality: 2000 });
    const with_ = (extra: NodeJS.ProcessEnv) => () => readConfig({ ...base(), CCTP_RELAYER_SECRET: relayer.secret(), ...extra });
    expect(with_({ CCTP_MAX_FEE_USDC: "0.25", CCTP_MIN_FINALITY: "1000" })()).toMatchObject({ cctp: { maxFeeUnits: 250_000n, minFinality: 1000 } });
    expect(with_({ CCTP_IRIS_URL: "https://iris-api.circle.com/" })).toThrow(/mainnet/);
    expect(with_({ CCTP_MAX_FEE_USDC: "0.0000001" })).toThrow(ConfigError);
    expect(with_({ CCTP_MIN_FINALITY: "500" })).toThrow(ConfigError);
    expect(() => readConfig({ ...base(), CCTP_RELAYER_SECRET: relayer.publicKey() })).toThrow(ConfigError);
  });

  it("turns private-receipt proofs on only with a long enough PROOF_SECRET", () => {
    expect(readConfig(base()).proofSecret).toBeUndefined();
    expect(readConfig({ ...base(), PROOF_SECRET: "cd".repeat(32) }).proofSecret).toBe("cd".repeat(32));
    expect(() => readConfig({ ...base(), PROOF_SECRET: "short" })).toThrow(/PROOF_SECRET/);
  });

  it("reads API_TRUST_PROXY as false, a hop count, a list of addresses or true", () => {
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("127.0.0.1, 10.0.0.0/8")).toEqual(["127.0.0.1", "10.0.0.0/8"]);
    expect(() => parseTrustProxy("0")).toThrow(ConfigError);
    expect(() => parseTrustProxy("11")).toThrow(ConfigError);
    expect(() => parseTrustProxy("railway")).toThrow(ConfigError);
    expect(readConfig({ ...base(), API_TRUST_PROXY: "1" }).trustProxy).toBe(1);
  });

  it("with one trusted hop, a forged X-Forwarded-For does not change the caller", async () => {
    // What API_TRUST_PROXY=1 gives Fastify: the address the platform proxy saw, not what the caller wrote.
    const ipWith = async (trust: Parameters<typeof fastifyTrustProxy>[0], forwarded?: string) => {
      const app = Fastify({ trustProxy: fastifyTrustProxy(trust) });
      app.get("/ip", (req) => ({ ip: req.ip }));
      const res = await app.inject({ method: "GET", url: "/ip", remoteAddress: "10.9.9.9", headers: forwarded ? { "x-forwarded-for": forwarded } : {} });
      await app.close();
      return (res.json() as { ip: string }).ip;
    };
    expect(await ipWith(1, "1.2.3.4, 203.0.113.7")).toBe("203.0.113.7");
    expect(await ipWith(1, "203.0.113.7")).toBe("203.0.113.7");
    expect(await ipWith(1)).toBe("10.9.9.9");
    expect(await ipWith(2, "1.2.3.4, 203.0.113.7")).toBe("1.2.3.4");
    expect(await ipWith(false, "1.2.3.4")).toBe("10.9.9.9");
    expect(await ipWith(["10.9.9.9"], "1.2.3.4, 203.0.113.7")).toBe("203.0.113.7");
  });
});

describe("deploy guide", () => {
  const guide = readFileSync(resolve(root, "DEPLOY.md"), "utf8");
  const dockerfile = readFileSync(resolve(root, "Dockerfile"), "utf8");

  it("documents every setting the three services read", () => {
    const names = new Set<string>();
    for (const file of ["services/api/src/config.ts", "services/anchor/src/config.ts", "services/mcp/src/config.ts"]) {
      for (const match of readFileSync(resolve(root, file), "utf8").matchAll(/(?:env\["|required\(env, "|secretKey\(env, "|integer\(env, ")([A-Z][A-Z0-9_]+)"/g)) {
        names.add(match[1] ?? "");
      }
    }
    expect(names.size).toBeGreaterThan(30);
    const missing = [...names].filter((name) => !guide.includes(`\`${name}\``));
    expect(missing).toEqual([]);
  });

  it("starts each service from a file that exists, and never bakes in a secret", () => {
    for (const service of ["api", "anchor", "mcp"]) {
      const entry = `services/${service}/src/main.ts`;
      expect(readFileSync(resolve(root, entry), "utf8")).toContain("readConfig");
      expect(guide).toContain(`node --import tsx ${entry}`);
    }
    expect(dockerfile).not.toMatch(/SECRET|DATABASE_URL/);
    expect(readFileSync(resolve(root, ".dockerignore"), "utf8")).toMatch(/^\.env$/m);
  });
});

describe("passkey relayer fee limits", () => {
  const kit = (extra: Record<string, string> = {}) => ({
    PASSKEY_RELAYER_SECRET: Keypair.random().secret(),
    TREASURY_KIT_WEBAUTHN_VERIFIER: StrKey.encodeContract(Buffer.alloc(32, 1)),
    TREASURY_KIT_THRESHOLD_POLICY: StrKey.encodeContract(Buffer.alloc(32, 2)),
    TREASURY_KIT_SPENDING_POLICY: StrKey.encodeContract(Buffer.alloc(32, 3)),
    TREASURY_KIT_ACCOUNT_WASM_HASH: "ab".repeat(32),
    ...extra,
  });

  it("pays at most 2 XLM per call and 10 XLM per person a day unless told otherwise", () => {
    expect(readPasskeyConfig(kit())).toMatchObject({ maxFeeStroopsPerCall: 20_000_000n, dailyFeeStroopsPerUser: 100_000_000n });
  });

  it("reads higher limits for while testnet rent is high, and refuses nonsense", () => {
    expect(readPasskeyConfig(kit({ PASSKEY_RELAYER_MAX_FEE_XLM: "150", PASSKEY_RELAYER_DAILY_XLM_PER_USER: "400.5" }))).toMatchObject({
      maxFeeStroopsPerCall: 1_500_000_000n,
      dailyFeeStroopsPerUser: 4_005_000_000n,
    });
    expect(() => readPasskeyConfig(kit({ PASSKEY_RELAYER_MAX_FEE_XLM: "0" }))).toThrow(/PASSKEY_RELAYER_MAX_FEE_XLM/);
    expect(() => readPasskeyConfig(kit({ PASSKEY_RELAYER_MAX_FEE_XLM: "lots" }))).toThrow(ConfigError);
  });

  it("caps the relayer for everyone: 2,000 XLM a day, 150 XLM a wallet, 3 wallets per IP, unless told otherwise", () => {
    expect(readPasskeyConfig(kit())).toMatchObject({ totalDailyFeeStroops: 20_000_000_000n, walletDeployMaxFeeStroops: 1_500_000_000n, walletsPerIpDaily: 3 });
    expect(
      readPasskeyConfig(kit({ PASSKEY_RELAYER_DAILY_XLM_TOTAL: "5000", PASSKEY_WALLET_DEPLOY_MAX_XLM: "200", PASSKEY_WALLETS_PER_IP_PER_DAY: "10" })),
    ).toMatchObject({ totalDailyFeeStroops: 50_000_000_000n, walletDeployMaxFeeStroops: 2_000_000_000n, walletsPerIpDaily: 10 });
    expect(() => readPasskeyConfig(kit({ PASSKEY_WALLETS_PER_IP_PER_DAY: "0" }))).toThrow(/PASSKEY_WALLETS_PER_IP_PER_DAY/);
    expect(() => readPasskeyConfig(kit({ PASSKEY_RELAYER_DAILY_XLM_TOTAL: "-1" }))).toThrow(/PASSKEY_RELAYER_DAILY_XLM_TOTAL/);
  });
});

describe("PayLine's own x402 facilitator", () => {
  it("is off without a key, so payments settle at FACILITATOR_URL", () => {
    expect(readConfig(base()).localFacilitator).toBeUndefined();
  });

  it("allows 0.05 XLM a payment unless told otherwise, and refuses nonsense", () => {
    const key = Keypair.random();
    const on = readConfig({ ...base(), X402_FACILITATOR_SECRET: key.secret() }).localFacilitator;
    expect(on?.signer.publicKey()).toBe(key.publicKey());
    expect(on?.maxFeeStroops).toBe(500_000n);
    expect(readConfig({ ...base(), X402_FACILITATOR_SECRET: key.secret(), X402_FACILITATOR_MAX_FEE_XLM: "0.2" }).localFacilitator?.maxFeeStroops).toBe(2_000_000n);
    for (const bad of ["0", "-1", "11", "lots", "0.12345678"]) {
      expect(() => readConfig({ ...base(), X402_FACILITATOR_SECRET: key.secret(), X402_FACILITATOR_MAX_FEE_XLM: bad })).toThrow(/X402_FACILITATOR_MAX_FEE_XLM/);
    }
    expect(() => readConfig({ ...base(), X402_FACILITATOR_SECRET: "not-a-key" })).toThrow(/X402_FACILITATOR_SECRET/);
  });

  it("refuses a key the API already uses for something else", () => {
    const env = base();
    expect(() => readConfig({ ...env, X402_FACILITATOR_SECRET: env["API_SEP10_SIGNING_SECRET"] })).toThrow(/used for nothing else/);
    expect(() => readConfig({ ...env, X402_FACILITATOR_SECRET: env["API_ANCHOR_CLIENT_SECRET"] })).toThrow(/used for nothing else/);
  });
});
