import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { seedDemoTeam, type ApiCall, type TeamMember } from "../smoke/demo-team.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

const USDC = 10_000_000n;

describe.skipIf(!url)("seeding the demo team through the payroll API", () => {
  let h: Harness;
  let ada: Keypair;
  let tunde: Keypair;
  let agent: Keypair;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.registry.reset();
    h.registry.admin = null;
    h.clock.offsetMs = 0;
    ada = Keypair.random();
    tunde = Keypair.random();
    agent = Keypair.random();
  });

  const api: ApiCall = async <T>(method: "GET" | "POST" | "PUT", path: string, token?: string, body?: unknown) => {
    const res = await h.app.inject({ method, url: path, headers: token ? bearer(token) : {}, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json<T>() };
  };
  const team = (adaNaira = 7000): TeamMember[] => {
    const adaBank = { bankCode: "058", accountNumber: "0123456789" };
    return [
      { name: "ada", owner: ada, kind: "human", nairaBps: adaNaira, usdcWallet: ada.publicKey(), bank: adaBank },
      { name: "tunde", owner: tunde, kind: "human", nairaBps: 10_000, usdcWallet: tunde.publicKey(), bank: { bankCode: "058", accountNumber: "0123456780" } },
      { name: "support_agent", owner: ada, kind: "agent", agent: agent.publicKey(), nairaBps: adaNaira, usdcWallet: ada.publicKey(), bank: adaBank },
    ];
  };
  const seed = (members: TeamMember[]) => seedDemoTeam({ api, employer: h.registry.treasury, members, sleep: () => Promise.resolve() });

  it("invites and onboards Ada, Tunde and Ada's support agent, each signed by the right key", async () => {
    const seeded = await seed(team());
    expect(seeded.map((m) => [m.name, m.payeeId, m.kind, m.owner, m.changes])).toEqual([
      ["ada", 1, "human", ada.publicKey(), ["invited", "accepted"]],
      ["tunde", 2, "human", tunde.publicKey(), ["invited", "accepted"]],
      ["support_agent", 3, "agent", ada.publicKey(), ["invited", "accepted"]],
    ]);
    expect(seeded.map((m) => m.accountName)).toEqual(["ADA OKAFOR", "BAYO ADE", "ADA OKAFOR"]);
    expect(h.registry.payees.get(3)).toMatchObject({ kind: "agent", owner: ada.publicKey(), agent: agent.publicKey(), active: true });
    expect(h.registry.destinations.get(2)).toMatchObject({ nairaBps: 10_000, usdcWallet: tunde.publicKey() });
    expect(h.registry.destinations.get(3)).toEqual(h.registry.destinations.get(1));

    // The agent's own key cannot change where its pay goes.
    const agentToken = await h.stellarToken(agent);
    const redirect = await api<{ code: string }>("PUT", "/v1/payees/3/destination", agentToken, { naira_bps: 0, usdc_wallet: agent.publicKey() });
    expect(redirect.status).toBe(403);

    // And the employer can run payroll for the team straight away.
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const employer = await h.stellarToken(h.registry.treasury);
    const run = await api<{ legs: { payee_id: number; naira_bps: number }[] }>("POST", "/v1/payroll-runs", employer, {
      lines: [1, 2, 3].map((payee_id) => ({ payee_id, gross_usdc: "100" })),
    });
    expect(run.status).toBe(201);
    expect(run.body.legs.map((l) => [l.payee_id, l.naira_bps])).toEqual([
      [1, 7000],
      [2, 10_000],
      [3, 7000],
    ]);
  });

  it("is safe to run again, and only the owner's key changes a split", async () => {
    await seed(team());
    const landed = h.registry.submitted.length;
    const again = await seed(team());
    expect(again.map((m) => [m.payeeId, m.changes])).toEqual([
      [1, []],
      [2, []],
      [3, []],
    ]);
    expect(h.registry.submitted).toHaveLength(landed);

    // A new plan for Ada's split: Ada signs the change for herself and for her agent; Tunde is untouched.
    const changed = await seed(team(5000));
    expect(changed.map((m) => [m.payeeId, m.changes])).toEqual([
      [1, ["destination changed"]],
      [2, []],
      [3, ["destination changed"]],
    ]);
    expect(h.registry.destinations.get(1)?.nairaBps).toBe(5000);
    expect(h.registry.destinations.get(3)?.nairaBps).toBe(5000);
  });

  it("stops with a clear message instead of guessing", async () => {
    const noBank: TeamMember = { name: "ada", owner: ada, kind: "human", nairaBps: 7000, usdcWallet: ada.publicKey() };
    await expect(seed([noBank])).rejects.toThrow(/takes naira and needs a bank account/);
    await expect(seedDemoTeam({ api, employer: Keypair.random(), members: team(), sleep: () => Promise.resolve() })).rejects.toThrow(/is not the registry's treasury \(GET \/v1\/treasury answered 403\)/);
  });

  it("on a registry whose admin is not the treasury, invites on chain with the admin and never through the API", async () => {
    h.registry.admin = Keypair.random();
    // Past the API's 30-second cache of the earlier tests' contract reads.
    h.clock.offsetMs = 3_600_000;
    const invited: string[] = [];
    const seeded = await seedDemoTeam({
      api,
      employer: h.registry.treasury,
      members: team().slice(0, 2),
      // The fake chain's invite, as the seed script's admin-signed invite_payee call. Waiting moves the API's clock.
      invite: ({ owner, kind }) => {
        invited.push(owner);
        return Promise.resolve({ payeeId: h.registry.seedPayee(owner, null, kind), url: "https://stellar.expert/explorer/testnet/tx/x" });
      },
      sleep: (ms) => {
        h.clock.offsetMs += ms;
        return Promise.resolve();
      },
    });
    expect(invited).toEqual([ada.publicKey(), tunde.publicKey()]);
    expect(seeded.map((m) => m.changes)).toEqual([
      ["invited", "accepted"],
      ["invited", "accepted"],
    ]);
    expect(h.registry.payees.get(1)).toMatchObject({ accepted: true, active: true });
    // The treasury's organization cannot invite: the API does not hold the admin.
    const token = await h.stellarToken(h.registry.treasury);
    expect((await api<{ code: string }>("POST", "/v1/payees", token, { owner: Keypair.random().publicKey(), kind: "human" })).body.code).toBe("forbidden");
  });
});
