import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Account, Address, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal } from "@stellar/stellar-sdk";
import { assertRunPayrollOnly } from "../src/demo-payroll.js";
import { requireDemoTreasury } from "../src/runtime.js";
import { CONTRACT_ID, bearer, harness, truncate, url, type Harness } from "./helpers.js";

const USDC = 10_000_000n;

interface DemoRun {
  status: string;
  totals: { gross_usdc: string; total_usdc: string };
  legs: { payee_id: number; gross_usdc: string }[];
  transactions: { status: string; hash: string; url: string | null }[];
}

describe.skipIf(!url)("demo payroll: one public button, a treasury key that can only pay", () => {
  let h: Harness;
  // Each test starts days after the last, so neither the 30-second cache of contract reads nor the run spacing carries over.
  let epoch = 0;
  const at = (ms: number) => {
    h.clock.offsetMs = epoch + ms;
  };
  beforeAll(async () => {
    h = await harness({ demoPayroll: { grossUsdc: 2n * USDC, maxPayees: 2, minIntervalMs: 300_000, maxRunsPerDay: 2 } });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.registry.reset();
    h.registry.admin = Keypair.random();
    epoch += 10 * 86_400_000;
    at(0);
  });

  const post = async <T>() => {
    const res = await h.app.inject({ method: "POST", url: "/v1/demo/payroll" });
    return { status: res.statusCode, body: res.json<T & { code?: string; message?: string }>() };
  };
  const get = async <T>() => {
    const res = await h.app.inject({ method: "GET", url: "/v1/demo/payroll" });
    return { status: res.statusCode, body: res.json<T & { code?: string; message?: string }>() };
  };
  /** The demo employer: what pnpm seed:demo does, minus the invites (seeded straight into the fake contract). */
  /** Signs in as the treasury: the first signed-in call makes the employer's organization. */
  const signIn = async () => {
    const token = await h.stellarToken(h.registry.treasury);
    expect((await h.app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) })).statusCode).toBe(200);
  };
  async function seed(payees: number): Promise<number[]> {
    await signIn();
    h.registry.balances.set(h.registry.treasury.publicKey(), 100n * USDC);
    return Array.from({ length: payees }, () => {
      const who = Keypair.random();
      return h.registry.seedPayee(who.publicKey(), { nairaBps: 0, usdcWallet: who.publicKey(), bankRef: "0".repeat(64) });
    });
  }

  it("is not ready until the demo employer has signed in and a payee has accepted", async () => {
    expect((await post()).body.code).toBe("demo_not_ready");
    await signIn();
    const none = await post();
    expect(none.status).toBe(409);
    expect(none.body.message).toContain("no demo payee");
  });

  it("pays the first ready payees a fixed amount, signed and sent by the server", async () => {
    const [first, second] = await seed(3);
    const status = await get<{ ready_payees: number; gross_usdc_per_payee: string; next_run_at: string | null; treasury: string }>();
    expect(status.body).toMatchObject({ ready_payees: 2, gross_usdc_per_payee: "2.0000000", next_run_at: null, treasury: h.registry.treasury.publicKey() });

    const run = await post<DemoRun>();
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.legs.map((l) => l.payee_id)).toEqual([first, second]);
    expect(run.body.legs.every((l) => l.gross_usdc === "2.0000000")).toBe(true);
    expect(run.body.transactions).toEqual([expect.objectContaining({ status: "succeeded", url: expect.stringContaining("stellar.expert/explorer/testnet/tx/") })]);
    expect(run.body.status).toBe("completed");
    // The answer names no owner, wallet or bank.
    expect(JSON.stringify(run.body)).not.toMatch(/owner|usdc_wallet|bank_ref|account/);
    // 2 payees x 2 USDC, plus the 0.5% fee as its own line.
    expect(h.registry.balances.get(h.registry.treasury.publicKey())).toBe(100n * USDC - 4n * USDC - 200_000n);
  });

  it("says so plainly when testnet's fees are above what one transaction may pay, and sends nothing", async () => {
    await seed(2);
    h.registry.feeTooHigh = 11_390_881_699n;
    const run = await post<DemoRun>();
    expect(run.status).toBe(503);
    expect(run.body.code).toBe("network_fee_too_high");
    expect(run.body.message).toContain("1139 XLM");
    expect(h.registry.balances.get(h.registry.treasury.publicKey())).toBe(100n * USDC);
    // A refused attempt does not use up the spacing.
    h.registry.feeTooHigh = null;
    expect((await post<DemoRun>()).status).toBe(201);
  });

  it("spaces runs out and caps them per day, for every caller together", async () => {
    await seed(1);
    expect((await post()).status).toBe(201);
    const soon = await post();
    expect(soon).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    expect((await get<{ next_run_at: string }>()).body.next_run_at).not.toBeNull();

    // Spacing and the daily cap go by the database's clock, so time passes by ageing the runs.
    const age = (seconds: number) => h.db.query("update payroll_runs set created_at = created_at - make_interval(secs => $1)", [seconds]);
    await age(301);
    at(301_000);
    expect((await post()).status).toBe(201);
    await age(400);
    at(701_000);
    // Two runs in 24 hours is this test's cap.
    expect((await post()).status).toBe(429);
    await age(86_400 - 300);
    at(86_400_000 + 401_000);
    expect((await post()).status).toBe(201);
  });

  it("refuses to run with a key that is also the registry's admin", async () => {
    await seed(1);
    h.registry.admin = null;
    const refused = await post();
    expect(refused).toMatchObject({ status: 409, body: { code: "demo_not_ready" } });
    expect(refused.body.message).toContain("admin");
    expect(h.registry.submitted).toHaveLength(0);
    await expect(requireDemoTreasury(h.registry, h.registry.treasury.publicKey())).rejects.toThrow(/admin/);
    h.registry.admin = Keypair.random();
    await expect(requireDemoTreasury(h.registry, h.registry.treasury.publicKey())).resolves.toBeUndefined();
    await expect(requireDemoTreasury(h.registry, Keypair.random().publicKey())).rejects.toThrow(/not the registry's treasury/);
  });
});

describe("assertRunPayrollOnly: the demo key signs nothing but run_payroll on this registry", () => {
  const treasury = Keypair.random();
  const build = (op: ReturnType<typeof Operation.invokeContractFunction> | ReturnType<typeof Operation.payment>, source = treasury.publicKey()) =>
    new TransactionBuilder(new Account(source, "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(op).setTimeout(60).build().toXDR();
  const call = (contract: string, fn: string) => Operation.invokeContractFunction({ contract, function: fn, args: [nativeToScVal(1, { type: "u64" })] });

  it("accepts one run_payroll call from the treasury", () => {
    expect(() => assertRunPayrollOnly(build(call(CONTRACT_ID, "run_payroll")), Networks.TESTNET, CONTRACT_ID, treasury.publicKey())).not.toThrow();
  });

  it("refuses other functions, other contracts, other sources and plain payments", () => {
    const other = Address.contract(Buffer.alloc(32, 7)).toString();
    const check = (xdr: string) => () => assertRunPayrollOnly(xdr, Networks.TESTNET, CONTRACT_ID, treasury.publicKey());
    expect(check(build(call(CONTRACT_ID, "invite_payee")))).toThrow(/invite_payee/);
    expect(check(build(call(other, "run_payroll")))).toThrow(/refusing to sign run_payroll on/);
    expect(check(build(call(CONTRACT_ID, "run_payroll"), Keypair.random().publicKey()))).toThrow(/from/);
    expect(check(build(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" })))).toThrow();
  });
});
