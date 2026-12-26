import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, Networks, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { feeBump } from "@payline/stellar";
import { nairaForUsdc } from "@payline/shared";
import { failureCode, runStatus } from "../src/payroll.js";
import { PAYROLL_RATE } from "./fake-anchor.js";
import { sign } from "./fake-registry.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

interface TxBody {
  id: string;
  kind: string;
  status: string;
  source: string;
  hash: string;
  xdr: string;
  network_passphrase: string;
  max_time: string;
  error_code: string | null;
  payee_id: number | null;
  url: string | null;
}
interface LegBody {
  payee_id: number;
  chunk: number;
  status: string;
  naira_bps: number;
  gross_usdc: string;
  naira_leg_usdc: string;
  usdc_leg_usdc: string;
  fee_usdc: string;
  amount_ngn: string;
  quote_id: string | null;
  bank: { account_number: string; account_name: string } | null;
  bank_reference: string | null;
  bank_transfer_id: string | null;
}
interface RunBody {
  id: string;
  run_id: string;
  status: string;
  reference_rate: string;
  reference_date: string;
  totals: { gross_usdc: string; fee_usdc: string; total_usdc: string; naira_leg_usdc: string; usdc_leg_usdc: string; amount_ngn: string };
  legs: LegBody[];
  transactions: TxBody[];
  settlement: string;
}
interface PayeeBody {
  id: number;
  owner: string;
  status: string;
  destination: { naira_bps: number; usdc_wallet: string; bank_ref: string; bank: { account_name: string } | null } | null;
}

const USDC = 10_000_000n;

describe.skipIf(!url)("payroll: payees, bank accounts, runs", () => {
  let h: Harness;
  let employer: string;
  let owner: Keypair;
  let ownerToken: string;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.registry.reset();
    h.clock.offsetMs = 0;
    employer = await h.stellarToken(h.registry.treasury);
    await h.app.inject({ method: "PUT", url: "/v1/organization/kind", headers: bearer(employer), payload: { kind: "business" } });
    owner = Keypair.random();
    ownerToken = await h.stellarToken(owner);
  });

  const call = async <T>(method: "GET" | "POST" | "PUT", path: string, token: string, payload?: object) => {
    const res = await h.app.inject({ method, url: path, headers: bearer(token), ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode, body: res.json<T & { code?: string; message?: string }>() };
  };
  const submit = (t: TxBody, token: string, who: Keypair) => call<TxBody>("POST", `/v1/transactions/${t.id}/submit`, token, { envelope: sign(t.xdr, who) });

  /** Owner registers their bank account and accepts with this split. Returns the payee id. */
  async function onboard(who: Keypair, token: string, nairaBps: number, accountNumber = "0123456789"): Promise<{ id: number; bankRef: string }> {
    const invite = await call<TxBody>("POST", "/v1/payees", employer, { owner: who.publicKey(), kind: "human" });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    const landed = await submit(invite.body, employer, h.registry.treasury);
    expect(landed.body, JSON.stringify(landed.body)).toMatchObject({ status: "succeeded" });
    const id = landed.body.payee_id as number;
    const bank = await call<{ bank_ref: string }>("POST", "/v1/bank-accounts", token, { bank_code: "058", account_number: accountNumber });
    expect(bank.status).toBe(201);
    const accept = await call<TxBody>("POST", `/v1/payees/${id}/accept`, token, { naira_bps: nairaBps, usdc_wallet: who.publicKey(), bank_ref: bank.body.bank_ref });
    expect(accept.status).toBe(201);
    expect((await submit(accept.body, token, who)).body.status).toBe("succeeded");
    return { id, bankRef: bank.body.bank_ref };
  }

  it("takes a transaction above the fee cap only in a fee bump its own source pays and signs", async () => {
    h.registry.overCap = true;
    const invite = await call<TxBody>("POST", "/v1/payees", employer, { owner: owner.publicKey(), kind: "human" });
    expect(invite.body).toMatchObject({ sign_with: "transaction", fee_bump: true });
    const inner = TransactionBuilder.fromXDR(invite.body.xdr, Networks.TESTNET) as Transaction;
    inner.sign(h.registry.treasury);

    // Signed but not wrapped: the network could not take it, so the API says what to do.
    const plain = await call("POST", `/v1/transactions/${invite.body.id}/submit`, employer, { envelope: inner.toXDR() });
    expect(plain.body.code).toBe("fee_bump_required");

    // Someone else paying for it is refused: nobody pays another account's fees through Payline.
    const stranger = Keypair.random();
    const theirs = feeBump(inner, stranger.publicKey(), Networks.TESTNET);
    theirs.sign(stranger);
    expect((await call("POST", `/v1/transactions/${invite.body.id}/submit`, employer, { envelope: theirs.toXDR() })).body.code).toBe("invalid_request");

    const bump = feeBump(inner, h.registry.treasury.publicKey(), Networks.TESTNET);
    bump.sign(h.registry.treasury);
    const landed = await call<TxBody>("POST", `/v1/transactions/${invite.body.id}/submit`, employer, { envelope: bump.toXDR() });
    expect(landed.body).toMatchObject({ status: "succeeded", hash: Buffer.from(bump.hash()).toString("hex") });
    expect(landed.body.payee_id).toEqual(expect.any(Number));
    // Sending the same fee bump again is harmless.
    expect((await call<TxBody>("POST", `/v1/transactions/${invite.body.id}/submit`, employer, { envelope: bump.toXDR() })).body.status).toBe("succeeded");
  });

  it("lists the payees a business employs and the ones its owner is paid as, each with its employer", async () => {
    const boss = Keypair.random();
    const token = await h.stellarToken(boss);
    await call("PUT", "/v1/organization/kind", token, { kind: "business" });
    await h.db.query(
      "update organizations o set employer_account = $1 from memberships m join identities i on i.user_id = m.user_id where m.organization_id = o.id and i.subject = $1",
      [boss.publicKey()],
    );
    const worker = Keypair.random().publicKey();
    const team = h.registry.seedPayee(worker, null, "human", boss.publicKey());
    const otherBoss = Keypair.random().publicKey();
    const mine = h.registry.seedPayee(boss.publicKey(), null, "human", otherBoss);
    h.registry.seedPayee(Keypair.random().publicKey(), null, "human", otherBoss); // neither theirs nor theirs to pay

    const list = await call<{ data: { id: number; employer: string; owner: string }[] }>("GET", "/v1/payees", token);
    expect(list.status).toBe(200);
    expect(list.body.data.map((p) => [p.id, p.employer, p.owner]).sort()).toEqual(
      [
        [team, boss.publicKey(), worker],
        [mine, otherBoss, boss.publicKey()],
      ].sort(),
    );
    expect((await call("GET", `/v1/payees/${mine}`, token)).status).toBe(200);
  });

  it("needs an account to pay from, and never pays another business's payee", async () => {
    // Signed in by email with no wallet: nothing to pay from.
    const stranger = await h.privyToken("did:privy:stranger");
    expect((await call("GET", "/v1/payroll-runs", stranger)).status).toBe(403);
    expect((await call("POST", "/v1/payees", stranger, { owner: owner.publicKey(), kind: "human" })).body.code).toBe("forbidden");
    // Another business with its own wallet runs its own payroll, but can't pay the first one's payee.
    const someone = Keypair.random();
    const { id } = await onboard(someone, await h.stellarToken(someone), 0);
    const refused = await call("POST", "/v1/payroll-runs", ownerToken, { lines: [{ payee_id: id, gross_usdc: "1" }] });
    expect(refused.body.code, JSON.stringify(refused.body)).toBe("payee_not_ready");
    expect(refused.body.message).toContain(`${id} (no such payee)`);
    // API keys never reach payroll: each step is signed by a person.
    const key = await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(employer), payload: { name: "server" } });
    expect((await call("GET", "/v1/payroll-runs", key.json<{ secret: string }>().secret)).status).toBe(403);
  });

  it("lets any business invite and pay its own team from its own account, apart from every other business", async () => {
    // The first business has a payee.
    const someone = Keypair.random();
    const first = await onboard(someone, await h.stellarToken(someone), 0);
    // A second business: its own wallet, its own payee.
    const boss = Keypair.random();
    const bossToken = await h.stellarToken(boss);
    expect((await call("PUT", "/v1/organization/kind", bossToken, { kind: "business" })).status).toBe(200);
    h.registry.balances.set(boss.publicKey(), 100n * USDC);
    const worker = Keypair.random();
    const workerToken = await h.stellarToken(worker);
    const invite = await call<TxBody>("POST", "/v1/payees", bossToken, { owner: worker.publicKey(), kind: "human" });
    expect(invite.body).toMatchObject({ kind: "invite_payee", source: boss.publicKey() });
    const landed = await submit(invite.body, bossToken, boss);
    expect(landed.body.status).toBe("succeeded");
    const mine = landed.body.payee_id as number;
    const accept = await call<TxBody>("POST", `/v1/payees/${mine}/accept`, workerToken, { naira_bps: 0, usdc_wallet: worker.publicKey() });
    expect((await submit(accept.body, workerToken, worker)).body.status).toBe("succeeded");

    // Each business sees only its own payees.
    expect((await call<{ data: PayeeBody[] }>("GET", "/v1/payees", bossToken)).body.data.map((p) => p.id)).toEqual([mine]);
    expect((await call<{ data: PayeeBody[] }>("GET", "/v1/payees", employer)).body.data.map((p) => p.id)).toEqual([first.id]);
    expect((await call("GET", `/v1/payees/${mine}`, employer)).status).toBe(404);
    expect((await call<{ account: string }>("GET", "/v1/treasury", bossToken)).body.account).toBe(boss.publicKey());

    // The second business pays its worker from its own account; the first one's balance is untouched.
    const before = h.registry.balances.get(h.registry.treasury.publicKey());
    const run = await call<RunBody>("POST", "/v1/payroll-runs", bossToken, { lines: [{ payee_id: mine, gross_usdc: "10" }] });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.transactions[0]).toMatchObject({ source: boss.publicKey() });
    expect((await submit(run.body.transactions[0] as TxBody, bossToken, boss)).body.status).toBe("succeeded");
    expect(h.registry.balances.get(worker.publicKey())).toBe(10n * USDC);
    expect(h.registry.balances.get(boss.publicKey())).toBe(100n * USDC - 10n * USDC - 5n * USDC / 100n);
    expect(h.registry.balances.get(h.registry.treasury.publicKey())).toBe(before);

    // The business's account is fixed now: a teammate signed in with another wallet can't pay from it.
    const { rows } = await h.db.query<{ employer_account: string }>("select employer_account from organizations o join memberships m on m.organization_id = o.id join identities i on i.user_id = m.user_id where i.subject = $1", [boss.publicKey()]);
    expect(rows[0]?.employer_account).toBe(boss.publicKey());
  });

  it("refuses payroll to the treasury's organization while it is an individual account, and serves it again as a business", async () => {
    expect((await call("PUT", "/v1/organization/kind", employer, { kind: "individual" })).status).toBe(200);
    const refused = await call("GET", "/v1/payroll-runs", employer);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).toContain("business accounts");
    expect((await call("POST", "/v1/payees", employer, { owner: owner.publicKey(), kind: "human" })).status).toBe(403);
    expect((await call("PUT", "/v1/organization/kind", employer, { kind: "business" })).status).toBe(200);
    expect((await call("GET", "/v1/payroll-runs", employer)).status).toBe(200);
  });

  it("invites a payee; only the owner can choose where the pay goes", async () => {
    const invite = await call<TxBody>("POST", "/v1/payees", employer, { owner: owner.publicKey(), kind: "human" });
    expect(invite.body).toMatchObject({ kind: "invite_payee", status: "prepared", source: h.registry.treasury.publicKey(), network_passphrase: "Test SDF Network ; September 2015" });
    // A signature from anyone but the admin does not land.
    expect((await submit(invite.body, employer, Keypair.random())).body).toMatchObject({ status: "failed", error_code: "rejected" });

    const again = await call<TxBody>("POST", "/v1/payees", employer, { owner: owner.publicKey(), kind: "human" });
    const landed = await submit(again.body, employer, h.registry.treasury);
    expect(landed.body).toMatchObject({ status: "succeeded", payee_id: 1 });
    expect(landed.body.url).toContain("stellar.expert/explorer/testnet/tx/");
    expect((await call<PayeeBody>("GET", "/v1/payees/1", employer)).body).toMatchObject({ id: 1, status: "invited", destination: null });

    const bank = await call<{ bank_ref: string; account_number: string; account_name: string }>("POST", "/v1/bank-accounts", ownerToken, {
      bank_code: "058",
      account_number: "0123456789",
    });
    expect(bank.body).toMatchObject({ account_number: "******6789", account_name: "ADA OKAFOR" });
    expect(bank.body.bank_ref).toMatch(/^[0-9a-f]{64}$/);
    expect((await call("POST", "/v1/bank-accounts", ownerToken, { bank_code: "058", account_number: "9999999999" })).body.code).toBe("account_not_found");

    const destination = { naira_bps: 6000, usdc_wallet: owner.publicKey(), bank_ref: bank.body.bank_ref };
    // The employer cannot redirect anyone's pay, and neither can another signed-in person.
    expect((await call("POST", "/v1/payees/1/accept", employer, destination)).body.code).toBe("forbidden");
    expect((await call("PUT", "/v1/payees/1/destination", employer, destination)).body.code).toBe("forbidden");
    expect((await call("POST", "/v1/payees/1/accept", ownerToken, { ...destination, bank_ref: "ab".repeat(32) })).body.code).toBe("bank_account_unknown");
    expect((await call("POST", "/v1/payees/1/accept", ownerToken, { naira_bps: 6000, usdc_wallet: owner.publicKey() })).body.code).toBe("invalid_request");

    const accept = await call<TxBody>("POST", "/v1/payees/1/accept", ownerToken, destination);
    expect(accept.body).toMatchObject({ kind: "accept_invite", source: owner.publicKey() });
    // The employer cannot see or send a transaction prepared for the owner.
    expect((await call("GET", `/v1/transactions/${accept.body.id}`, employer)).status).toBe(404);
    expect((await submit(accept.body, ownerToken, owner)).body.status).toBe("succeeded");

    const list = await call<{ data: PayeeBody[] }>("GET", "/v1/payees", employer);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ id: 1, status: "active", destination: { naira_bps: 6000, bank: { account_name: "ADA OKAFOR" } } });
    // The owner sees their own payee; someone else sees none.
    expect((await call<{ data: PayeeBody[] }>("GET", "/v1/payees", ownerToken)).body.data.map((p) => p.id)).toEqual([1]);
    const other = await h.stellarToken(Keypair.random());
    expect((await call<{ data: PayeeBody[] }>("GET", "/v1/payees", other)).body.data).toEqual([]);
    expect((await call("GET", "/v1/payees/1", other)).status).toBe(404);

    // Accepting twice is refused; changing goes through PUT.
    expect((await call("POST", "/v1/payees/1/accept", ownerToken, destination)).body.code).toBe("invalid_request");
    const change = await call<TxBody>("PUT", "/v1/payees/1/destination", ownerToken, { naira_bps: 0, usdc_wallet: owner.publicKey() });
    expect(change.body.kind).toBe("set_destination");
    expect((await submit(change.body, ownerToken, owner)).body.status).toBe("succeeded");
    expect((await call<PayeeBody>("GET", "/v1/payees/1", ownerToken)).body.destination).toMatchObject({ naira_bps: 0, bank_ref: "0".repeat(64), bank: null });
  });

  it("lets the business take a payee off its payroll and invite them back; nobody else can", async () => {
    const { id, bankRef } = await onboard(owner, ownerToken, 5000);
    // Neither the payee nor another business can remove them.
    expect((await call("POST", `/v1/payees/${id}/remove`, ownerToken)).status).toBe(403);
    const boss = Keypair.random();
    const bossToken = await h.stellarToken(boss);
    await call("PUT", "/v1/organization/kind", bossToken, { kind: "business" });
    expect((await call("POST", `/v1/payees/${id}/remove`, bossToken)).status).toBe(404);
    // Only a removed payee can be invited back.
    expect((await call("POST", `/v1/payees/${id}/reinvite`, employer)).body.code).toBe("payee_state");

    const remove = await call<TxBody>("POST", `/v1/payees/${id}/remove`, employer);
    expect(remove.status, JSON.stringify(remove.body)).toBe(201);
    expect(remove.body).toMatchObject({ kind: "remove_payee", source: h.registry.treasury.publicKey(), payee_id: id });
    // Signed by anyone but the business, it doesn't land.
    expect((await submit(remove.body, employer, Keypair.random())).body.status).toBe("failed");
    const again = await call<TxBody>("POST", `/v1/payees/${id}/remove`, employer);
    expect((await submit(again.body, employer, h.registry.treasury)).body.status).toBe("succeeded");
    expect((await call<PayeeBody>("GET", `/v1/payees/${id}`, employer)).body.status).toBe("removed");
    expect((await call<PayeeBody>("GET", `/v1/payees/${id}`, ownerToken)).body.status).toBe("removed");
    expect((await call("POST", `/v1/payees/${id}/remove`, employer)).body.code).toBe("payee_state");
    // A removed payee can't be paid.
    const refused = await call("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: id, gross_usdc: "1" }] });
    expect(refused.body.code, JSON.stringify(refused.body)).toBe("payee_not_ready");

    // Invited back: unpaid until the owner accepts again and chooses the destination themselves.
    const back = await call<TxBody>("POST", `/v1/payees/${id}/reinvite`, employer);
    expect(back.body.kind).toBe("reinvite_payee");
    expect((await submit(back.body, employer, h.registry.treasury)).body.status).toBe("succeeded");
    expect((await call<PayeeBody>("GET", `/v1/payees/${id}`, employer)).body.status).toBe("invited");
    const accept = await call<TxBody>("POST", `/v1/payees/${id}/accept`, ownerToken, { naira_bps: 3000, usdc_wallet: owner.publicKey(), bank_ref: bankRef });
    expect((await submit(accept.body, ownerToken, owner)).body.status).toBe("succeeded");
    expect((await call<PayeeBody>("GET", `/v1/payees/${id}`, employer)).body).toMatchObject({ status: "active", destination: { naira_bps: 3000 } });
  });

  it("previews a run, pays it in one signed call, and follows the naira leg to the bank", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    const bayo = Keypair.random();
    const bayoId = h.registry.seedPayee(bayo.publicKey(), { nairaBps: 0, usdcWallet: bayo.publicKey(), bankRef: "0".repeat(64) });
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);

    const preview = await call<RunBody>("POST", "/v1/payroll-runs", employer, {
      lines: [
        { payee_id: ada.id, gross_usdc: "100" },
        { payee_id: bayoId, gross_usdc: "50" },
      ],
    });
    expect(preview.status).toBe(201);
    const run = preview.body;
    const kobo = nairaForUsdc(60n * USDC, PAYROLL_RATE);
    expect(run).toMatchObject({
      status: "awaiting_signature",
      reference_rate: "1397.0317000",
      reference_date: "2026-12-14",
      settlement: "Live Stellar Testnet settlement · sandbox bank payout",
      // The fee is its own line on top of gross: ceil(0.5% of each leg).
      totals: { gross_usdc: "150.0000000", fee_usdc: "0.7500000", total_usdc: "150.7500000", naira_leg_usdc: "60.0000000", usdc_leg_usdc: "90.0000000" },
    });
    expect(run.totals.amount_ngn).toBe((Number(kobo) / 100).toFixed(2));
    expect(run.legs[0]).toMatchObject({ payee_id: ada.id, naira_leg_usdc: "60.0000000", usdc_leg_usdc: "40.0000000", fee_usdc: "0.5000000", bank: { account_name: "ADA OKAFOR" } });
    expect(run.legs[0]?.quote_id).toMatch(/^pq_fake/);
    expect(run.legs[1]).toMatchObject({ payee_id: bayoId, quote_id: null, naira_leg_usdc: "0.0000000", bank: null });
    expect(run.transactions).toHaveLength(1);
    const tx = run.transactions[0] as TxBody;
    expect(tx).toMatchObject({ kind: "run_payroll", source: h.registry.treasury.publicKey() });
    // Signed in time to land before the quote expires.
    expect(new Date(tx.max_time).getTime()).toBeLessThan(h.anchor.payrollQuotes.values().next().value?.expires.getTime() ?? 0);

    // Only the exact transaction that was prepared is sent.
    const other = await call<TxBody>("PUT", `/v1/payees/${ada.id}/destination`, ownerToken, { naira_bps: 6000, usdc_wallet: owner.publicKey(), bank_ref: ada.bankRef });
    expect((await call("POST", `/v1/transactions/${tx.id}/submit`, employer, { envelope: sign(other.body.xdr, owner) })).body.code).toBe("transaction_mismatch");
    expect((await call("POST", `/v1/transactions/${tx.id}/submit`, employer, { envelope: tx.xdr })).body.code).toBe("invalid_request");

    const landed = await submit(tx, employer, h.registry.treasury);
    expect(landed.body.status).toBe("succeeded");
    // Sending it again is harmless.
    expect((await submit(tx, employer, h.registry.treasury)).body.status).toBe("succeeded");
    expect(h.registry.submitted).toHaveLength(3);

    // Money moved once: USDC legs to wallets, naira legs to the anchor, the fee to fee_to.
    expect(h.registry.balances.get(h.registry.treasury.publicKey())).toBe(1_000n * USDC - 150n * USDC - 7_500_000n);
    expect(h.registry.balances.get(owner.publicKey())).toBe(40n * USDC);
    expect(h.registry.balances.get(bayo.publicKey())).toBe(50n * USDC);
    expect(h.registry.balances.get(h.registry.anchorAccount)).toBe(60n * USDC);
    expect(h.registry.balances.get(h.registry.feeTo)).toBe(7_500_000n);
    expect(h.registry.receipts.get(`${run.run_id}:${ada.id}`)).toMatchObject({ status: "Settled", ngnOut: kobo });
    expect(h.registry.receipts.get(`${run.run_id}:${bayoId}`)).toMatchObject({ status: "Paid" });

    // The anchor was told which naira leg to pay.
    expect(h.anchor.legs).toEqual([expect.objectContaining({ run_id: run.run_id, payee_id: ada.id, status: "awaiting_receipt" })]);
    let after = (await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body;
    expect(after.status).toBe("settling");
    expect(after.legs.map((l) => l.status)).toEqual(["settling", "paid"]);
    // Not every leg is final yet: no payroll_run.settled.
    const settledEvents = async () =>
      (await h.db.query<{ data: { payroll_run: RunBody } }>("select data from events where type = 'payroll_run.settled'")).rows.map((r) => r.data.payroll_run);
    await h.payroll.syncDue();
    expect(await settledEvents()).toEqual([]);

    // Sent to the bank: the transfer id shows before the bank confirms.
    h.anchor.moveLeg(BigInt(run.run_id), ada.id, { status: "paying_bank", bank_transfer_id: "API-TRANSFER-1" });
    after = (await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body;
    expect(after.legs[0]).toMatchObject({ status: "paying_bank", bank_transfer_id: "API-TRANSFER-1", bank_reference: null });
    expect(after.legs[1]).toMatchObject({ bank_transfer_id: null });

    h.anchor.moveLeg(BigInt(run.run_id), ada.id, { status: "paid", bank_reference: "NMB-1" });
    after = (await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body;
    expect(after.status).toBe("completed");
    expect(after.legs[0]).toMatchObject({ status: "paid", bank_transfer_id: "API-TRANSFER-1", bank_reference: "NMB-1" });
    expect((await call<{ data: RunBody[] }>("GET", "/v1/payroll-runs", employer)).body.data.map((r) => r.id)).toEqual([run.id]);

    // Every leg final: the worker announces the run once, with the run as it ended.
    await h.db.query("update payroll_runs set next_close_check_at = now() - interval '1 second'");
    await h.payroll.syncDue();
    await h.payroll.syncDue();
    const announced = await settledEvents();
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({ id: run.id, status: "completed", legs: [{ status: "paid", bank_reference: "NMB-1" }, { status: "paid" }] });
  });

  it("closes a run whose naira leg the anchor abandoned, showing it as needs_support; one still in needs_support keeps it open", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "100" }] })).body;
    const tx = run.transactions[0] as TxBody;
    expect((await submit(tx, employer, h.registry.treasury)).body.status).toBe("succeeded");
    await h.payroll.syncDue();
    const closed = async () => (await h.db.query<{ closed_at: Date | null }>("select closed_at from payroll_runs where id = $1", [run.id])).rows[0]?.closed_at ?? null;
    const check = async () => {
      await h.db.query("update payroll_runs set next_close_check_at = now() - interval '1 second' where id = $1", [run.id]);
      await h.payroll.syncDue();
    };

    // Waiting on a person: the operator can still retry or refund it, so the run stays open.
    h.anchor.moveLeg(BigInt(run.run_id), ada.id, { status: "needs_support", failure: "bank refused 5 times" });
    await check();
    expect(await closed()).toBeNull();

    // Abandoned: the anchor never moves it again. It reads as needs_support, and the run closes.
    h.anchor.moveLeg(BigInt(run.run_id), ada.id, { status: "abandoned", failure: "no receipt on-chain" });
    const after = (await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body;
    expect(after.legs[0]).toMatchObject({ status: "needs_support", failure: "no receipt on-chain" });
    expect(after.status).toBe("needs_support");
    await check();
    expect(await closed()).not.toBeNull();
    const events = await h.db.query<{ data: { payroll_run: RunBody } }>("select data from events where type = 'payroll_run.settled'");
    expect(events.rows.map((r) => r.data.payroll_run.id)).toEqual([run.id]);
  });

  it("refuses a run the contract would refuse, before anything is signed", async () => {
    const ada = await onboard(owner, ownerToken, 5000);
    const invited = h.registry.seedPayee(Keypair.random().publicKey(), null);
    const lines = (ids: number[]) => ({ lines: ids.map((payee_id) => ({ payee_id, gross_usdc: "10" })) });

    expect((await call("POST", "/v1/payroll-runs", employer, lines([ada.id]))).body.code).toBe("treasury_short");
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const notReady = await call("POST", "/v1/payroll-runs", employer, lines([ada.id, invited, 99]));
    expect(notReady.body.code).toBe("payee_not_ready");
    expect(notReady.body.message).toContain(`${invited} (invite not accepted)`);
    expect(notReady.body.message).toContain("99 (no such payee)");
    expect((await call("POST", "/v1/payroll-runs", employer, lines([ada.id, ada.id]))).body.code).toBe("invalid_request");
    expect((await call("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "0" }] })).body.code).toBe("invalid_amount");
    // Under ₦100 for the naira share: the anchor will not quote it.
    expect((await call("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "0.1" }] })).body.code).toBe("invalid_amount");
    // The reference rate must be the same for every leg of a run.
    const bayo = Keypair.random();
    const bayoId = (await onboard(bayo, await h.stellarToken(bayo), 5000, "0123456780")).id;
    h.anchor.referenceDates = ["2026-12-14", "2026-12-15"];
    expect((await call("POST", "/v1/payroll-runs", employer, lines([ada.id, bayoId]))).body.code).toBe("anchor_unavailable");
    expect(h.registry.submitted).toHaveLength(4);
  });

  it("fails cleanly when an owner changes their destination after the preview", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "100" }] })).body;

    const change = await call<TxBody>("PUT", `/v1/payees/${ada.id}/destination`, ownerToken, { naira_bps: 0, usdc_wallet: owner.publicKey() });
    expect((await submit(change.body, ownerToken, owner)).body.status).toBe("succeeded");

    const landed = await submit(run.transactions[0] as TxBody, employer, h.registry.treasury);
    expect(landed.body).toMatchObject({ status: "failed", error_code: "destination_changed" });
    const after = (await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body;
    expect(after.status).toBe("failed");
    expect(after.legs[0]?.status).toBe("failed");
    expect(h.registry.balances.get(h.registry.treasury.publicKey())).toBe(1_000n * USDC);
    expect(h.anchor.legs).toEqual([]);
  });

  it("honours Idempotency-Key on payroll previews and invites", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const preview = () =>
      h.app.inject({ method: "POST", url: "/v1/payroll-runs", headers: { ...bearer(employer), "idempotency-key": "run-dec" }, payload: { lines: [{ payee_id: ada.id, gross_usdc: "100" }] } });
    const first = await preview();
    const again = await preview();
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json<RunBody>().id).toBe(first.json<RunBody>().id);
    expect((await h.db.query("select 1 from payroll_runs")).rowCount).toBe(1);
    const invite = () =>
      h.app.inject({ method: "POST", url: "/v1/payees", headers: { ...bearer(employer), "idempotency-key": "invite-1" }, payload: { owner: Keypair.random().publicKey(), kind: "human" } });
    expect((await invite()).statusCode).toBe(201);
    // Another owner under the same key is a different request.
    expect((await invite()).json()).toMatchObject({ code: "idempotency_conflict" });
  });

  it("closes a run nobody signed without announcing it as settled", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "100" }] })).body;
    h.clock.offsetMs += 60 * 60_000;
    await h.payroll.syncDue();
    const row = await h.db.query<{ closed_at: Date | null }>("select closed_at from payroll_runs where id = $1", [run.id]);
    expect(row.rows[0]?.closed_at).not.toBeNull();
    expect((await h.db.query("select 1 from events where type = 'payroll_run.settled'")).rowCount).toBe(0);
  });

  it("reads payees from the contract once for many list calls, and sees a change made through the API at once", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    await call("GET", "/v1/payees", employer);
    const reads = h.registry.payeeReads;
    for (let i = 0; i < 5; i++) expect((await call<{ data: PayeeBody[] }>("GET", "/v1/payees", employer)).body.data).toHaveLength(1);
    expect((await call<{ data: PayeeBody[] }>("GET", "/v1/payees", ownerToken)).body.data).toHaveLength(1);
    expect(h.registry.payeeReads).toBe(reads);
    const change = await call<TxBody>("PUT", `/v1/payees/${ada.id}/destination`, ownerToken, { naira_bps: 0, usdc_wallet: owner.publicKey() });
    expect((await submit(change.body, ownerToken, owner)).body.status).toBe("succeeded");
    const list = await call<{ data: PayeeBody[] }>("GET", "/v1/payees", employer);
    expect(list.body.data[0]?.destination).toMatchObject({ naira_bps: 0 });
  });

  it("shows an unsigned transaction past its time as expired without writing on the read", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "100" }] })).body;
    const tx = run.transactions[0] as TxBody;
    h.clock.offsetMs = 10 * 60_000;
    expect((await call<TxBody>("GET", `/v1/transactions/${tx.id}`, employer)).body.status).toBe("expired");
    expect((await call<{ data: RunBody[] }>("GET", "/v1/payroll-runs", employer)).body.data[0]?.status).toBe("expired");
    const stored = async () => (await h.db.query<{ status: string }>("select status from prepared_txs where id = $1", [tx.id])).rows[0]?.status;
    expect(await stored()).toBe("prepared");
    // The worker writes it.
    await h.payroll.syncDue();
    expect(await stored()).toBe("expired");
  });

  it("expires a run nobody signed in time", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "100" }] })).body;
    h.clock.offsetMs = 10 * 60_000;
    expect((await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body.status).toBe("expired");
    expect((await submit(run.transactions[0] as TxBody, employer, h.registry.treasury)).body.code).toBe("transaction_expired");
  });

  it("follows a slow transaction with the worker and hands the chunk to the anchor", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "100" }] })).body;

    h.registry.slowNext = true;
    expect((await submit(run.transactions[0] as TxBody, employer, h.registry.treasury)).body.status).toBe("pending");
    expect((await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body.status).toBe("in_progress");
    expect(h.anchor.legs).toEqual([]);

    // The anchor is down when the worker first sees it land; registration waits for the next tick.
    h.anchor.failWith = { status: 503, code: "internal" };
    await h.payroll.syncDue();
    expect((await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body.transactions[0]?.status).toBe("succeeded");
    expect(h.anchor.legs).toEqual([]);
    h.anchor.failWith = null;
    await h.payroll.syncDue();
    expect(h.anchor.legs).toHaveLength(1);
    expect((await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body.status).toBe("settling");
  });

  it("splits more than 50 payees into chunks of 50", async () => {
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000_000n * USDC);
    const ids = Array.from({ length: 51 }, () => {
      const k = Keypair.random().publicKey();
      return h.registry.seedPayee(k, { nairaBps: 0, usdcWallet: k, bankRef: "0".repeat(64) });
    });
    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, { lines: ids.map((payee_id) => ({ payee_id, gross_usdc: "1.5" })) })).body;
    expect(run.transactions.map((t) => t.kind)).toEqual(["run_payroll", "run_payroll"]);
    // Built one after the other from the treasury, so both can be signed now and sent in order.
    expect(h.registry.prepared.map((p) => p.sequenceOffset)).toEqual([0, 1]);
    expect(run.legs.filter((l) => l.chunk === 1).map((l) => l.payee_id)).toEqual([ids[50]]);
    // No naira legs: the CBN rate comes from the reference source, not a quote.
    expect(run.reference_rate).toBe("1397.0317000");

    expect((await submit(run.transactions[0] as TxBody, employer, h.registry.treasury)).body.status).toBe("succeeded");
    expect((await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body.status).toBe("awaiting_signature");
    expect((await submit(run.transactions[1] as TxBody, employer, h.registry.treasury)).body.status).toBe("succeeded");
    expect((await call<RunBody>("GET", `/v1/payroll-runs/${run.id}`, employer)).body.status).toBe("completed");
  });

  it("gives each payee their payslips with the receipt read back from the contract", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    // Ada also owns an agent payee: its payslips show under her too.
    const agentId = h.registry.seedPayee(owner.publicKey(), { nairaBps: 0, usdcWallet: owner.publicKey(), bankRef: "0".repeat(64) }, "agent");
    const bayo = Keypair.random();
    const bayoToken = await h.stellarToken(bayo);
    const bayoId = h.registry.seedPayee(bayo.publicKey(), { nairaBps: 0, usdcWallet: bayo.publicKey(), bankRef: "0".repeat(64) });
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_000n * USDC);
    const lines = { lines: [ada.id, agentId, bayoId].map((payee_id) => ({ payee_id, gross_usdc: "100" })) };

    // A preview nobody signed is not a payslip.
    const unsigned = (await call<RunBody>("POST", "/v1/payroll-runs", employer, lines)).body;
    expect((await call<{ data: unknown[] }>("GET", "/v1/payslips", ownerToken)).body.data).toEqual([]);
    expect((await call("GET", `/v1/payslips/${unsigned.id}-${ada.id}`, ownerToken)).status).toBe(404);

    const run = (await call<RunBody>("POST", "/v1/payroll-runs", employer, lines)).body;
    expect((await submit(run.transactions[0] as TxBody, employer, h.registry.treasury)).body.status).toBe("succeeded");
    await h.payroll.syncDue();

    interface SlipBody {
      id: string;
      payee_id: number;
      kind: string;
      status: string;
      amount_ngn: string;
      gap: string | null;
      fee_usdc: string;
      transaction: { hash: string; url: string };
      settlement: string;
      on_chain?: { state: string; call: string; contract_id: string | null; mismatches: string[]; receipt: { amount_ngn: string; status: string } | null };
    }
    const mine = (await call<{ data: SlipBody[]; next_cursor: string | null }>("GET", "/v1/payslips", ownerToken)).body;
    expect(mine.data.map((p) => [p.payee_id, p.kind])).toEqual([
      [agentId, "agent"],
      [ada.id, "human"],
    ]);
    expect(mine.next_cursor).toBeNull();
    const adaSlip = mine.data[1] as SlipBody;
    expect(adaSlip).toMatchObject({
      id: `${run.id}-${ada.id}`,
      status: "settling",
      amount_ngn: run.legs[0]?.amount_ngn,
      fee_usdc: "0.5000000",
      settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    });
    expect(adaSlip.gap).toMatch(/CBN rate/);
    expect(adaSlip.transaction.url).toBe(`https://stellar.expert/explorer/testnet/tx/${run.transactions[0]?.hash}`);

    // One payslip carries its on-chain proof.
    const one = (await call<SlipBody>("GET", `/v1/payslips/${adaSlip.id}`, ownerToken)).body;
    expect(one.on_chain).toMatchObject({ state: "verified", call: `receipt(Payroll(${run.run_id}, ${ada.id}))`, mismatches: [], receipt: { amount_ngn: adaSlip.amount_ngn, status: "settled" } });
    expect(one.on_chain?.contract_id).toMatch(/^C[A-Z2-7]{55}$/);
    // The bank paid: the payslip follows the anchor.
    h.anchor.moveLeg(BigInt(run.run_id), ada.id, { status: "paid", bank_reference: "NMB-7" });
    expect((await call<SlipBody>("GET", `/v1/payslips/${adaSlip.id}`, ownerToken)).body).toMatchObject({ status: "paid", bank_reference: "NMB-7" });

    // A receipt that disagrees with our record is called out, field by field.
    const chain = await h.receipts.payrollReceipt(BigInt(run.run_id), ada.id);
    h.receipts.payroll.set(`${run.run_id}:${ada.id}`, { ...(chain as NonNullable<typeof chain>), ngnOut: 1n });
    expect((await call<SlipBody>("GET", `/v1/payslips/${adaSlip.id}`, ownerToken)).body.on_chain).toMatchObject({ state: "mismatch", mismatches: ["amount_ngn"] });
    h.receipts.failing = true;
    expect((await call<SlipBody>("GET", `/v1/payslips/${adaSlip.id}`, ownerToken)).body.on_chain?.state).toBe("unavailable");
    h.receipts.failing = false;

    // Nobody sees another payee's payslip; the employer sees all, and can filter by payee and page.
    expect((await call<{ data: SlipBody[] }>("GET", "/v1/payslips", bayoToken)).body.data.map((p) => p.payee_id)).toEqual([bayoId]);
    expect((await call("GET", `/v1/payslips/${adaSlip.id}`, bayoToken)).status).toBe(404);
    expect((await call("GET", `/v1/payslips/${adaSlip.id}`, await h.privyToken("did:privy:stranger"))).status).toBe(404);
    expect((await call<{ data: SlipBody[] }>("GET", "/v1/payslips", employer)).body.data.map((p) => p.payee_id)).toEqual([bayoId, agentId, ada.id]);
    expect((await call<{ data: SlipBody[] }>("GET", `/v1/payslips?payee_id=${bayoId}`, employer)).body.data.map((p) => p.payee_id)).toEqual([bayoId]);
    const first = (await call<{ data: SlipBody[]; next_cursor: string }>("GET", "/v1/payslips?limit=2", employer)).body;
    expect(first.data.map((p) => p.payee_id)).toEqual([bayoId, agentId]);
    const second = (await call<{ data: SlipBody[]; next_cursor: string | null }>("GET", `/v1/payslips?limit=2&cursor=${first.next_cursor}`, employer)).body;
    expect(second).toMatchObject({ next_cursor: null });
    expect(second.data.map((p) => p.payee_id)).toEqual([ada.id]);
    expect((await call("GET", "/v1/payslips?cursor=nonsense", employer)).body.code).toBe("invalid_request");

    // Ada starts running payroll for her own business: she still sees the payslips paid to her.
    await h.db.query(
      "update organizations o set employer_account = $1 from memberships m join identities i on i.user_id = m.user_id where m.organization_id = o.id and i.subject = $1",
      [owner.publicKey()],
    );
    expect((await call<{ data: SlipBody[] }>("GET", "/v1/payslips", ownerToken)).body.data.map((p) => p.payee_id)).toEqual([agentId, ada.id]);
    expect((await call("GET", `/v1/payslips/${adaSlip.id}`, ownerToken)).status).toBe(200);
    expect((await call("GET", "/v1/payslips/nonsense", employer)).status).toBe(404);
  });

  it("shows the employer its treasury balance, and nobody else", async () => {
    h.registry.balances.set(h.registry.treasury.publicKey(), 1_234n * USDC + 5n);
    const t = await call<{ account: string; usdc_balance: string; fee_bps: number; url: string }>("GET", "/v1/treasury", employer);
    expect(t.body).toMatchObject({
      account: h.registry.treasury.publicKey(),
      usdc_balance: "1234.0000005",
      usdc_ready: true,
      fee_bps: 50,
      url: `https://stellar.expert/explorer/testnet/account/${h.registry.treasury.publicKey()}`,
    });
    // Anyone who isn't a business sees no treasury at all.
    expect((await call("GET", "/v1/treasury", ownerToken)).status).toBe(403);
  });

  it("shows a new wallet with no USDC trustline as not ready, not as a server error, and refuses its run clearly", async () => {
    const ada = await onboard(owner, ownerToken, 6000);
    h.registry.noTrustline.add(h.registry.treasury.publicKey());
    const t = await call<{ usdc_balance: string; usdc_ready: boolean }>("GET", "/v1/treasury", employer);
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ usdc_balance: "0.0000000", usdc_ready: false });
    const run = await call<{ code: string; message: string }>("POST", "/v1/payroll-runs", employer, { lines: [{ payee_id: ada.id, gross_usdc: "10" }] });
    expect(run.body.code).toBe("treasury_short");
    expect(run.body.message).toMatch(/trustline/);
    h.registry.noTrustline.clear();
  });

  it("answers 503 when Stellar RPC is down", async () => {
    h.registry.failing = true;
    expect((await call("GET", "/v1/payees", employer)).body.code).toBe("chain_unavailable");
  });
});

describe("payroll status rules", () => {
  it("derives a run's status from its transactions and legs", () => {
    expect(runStatus(["prepared", "prepared"], ["awaiting_signature"])).toBe("awaiting_signature");
    expect(runStatus(["succeeded", "prepared"], ["paid", "awaiting_signature"])).toBe("awaiting_signature");
    expect(runStatus(["succeeded", "pending"], ["paid", "in_progress"])).toBe("in_progress");
    expect(runStatus(["succeeded", "expired"], ["paid", "expired"])).toBe("partial");
    expect(runStatus(["failed", "expired"], ["failed", "expired"])).toBe("failed");
    expect(runStatus(["expired"], ["expired"])).toBe("expired");
    expect(runStatus(["succeeded"], ["paid", "refunded"])).toBe("completed");
    expect(runStatus(["succeeded"], ["paid", "needs_support"])).toBe("needs_support");
    expect(runStatus(["pending"], ["in_progress"])).toBe("in_progress");
  });

  it("names on-chain failures", () => {
    expect(failureCode(7)).toBe("destination_changed");
    expect(failureCode(11)).toBe("already_paid");
    expect(failureCode(19)).toBe("treasury_short");
    expect(failureCode(null)).toBe("rejected");
    expect(failureCode(2)).toBe("contract_error_2");
  });
});
