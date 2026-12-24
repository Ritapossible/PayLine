import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { buildEvmBurnIntent, decodeBurnMessageV2, parseForwarderHookData, SOURCES, STELLAR_TESTNET, hexToBytes, type BurnMessageV2 } from "@payline/chains";
import { mockBurnMessage } from "@payline/chains/testing";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

interface FundingBody {
  id: string;
  status: string;
  reference: string;
  source_chain: string;
  source_domain: number;
  destination_domain: number;
  amount_usdc: string;
  max_fee_usdc: string;
  treasury: string;
  burn: {
    chain_id: number;
    usdc: string;
    token_messenger: string;
    mint_recipient: string;
    destination_caller: string;
    hook_data: string;
    min_finality_threshold: number;
    transactions: { step: string; chain_id: number; to: string; data: string; value: string }[];
  };
  burn_tx_hash: string | null;
  burn_tx_url: string | null;
  cctp_nonce: string | null;
  fee_executed_usdc: string | null;
  credit_usdc: string | null;
  receive_tx_hash: string | null;
  receive_tx_url: string | null;
  received_ledger: number | null;
  received_at: string | null;
  failure: { code: string; message: string } | null;
}

const BURN = `0x${"1a".repeat(32)}`;
const NONCE = `0x${"7e".repeat(32)}` as const;

describe.skipIf(!url)("treasury funding over CCTP", () => {
  let h: Harness;
  let employer: string;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.registry.reset();
    h.attestations.reset();
    h.receiver.reset();
    h.clock.offsetMs = 0;
    employer = await h.stellarToken(h.registry.treasury);
    // A business funds the account it pays payroll from.
    await h.app.inject({ method: "PUT", url: "/v1/organization/kind", headers: bearer(employer), payload: { kind: "business" } });
  });

  const call = async <T>(method: "GET" | "POST", path: string, token: string, payload?: object) => {
    const res = await h.app.inject({ method, url: path, headers: bearer(token), ...(payload === undefined ? {} : { payload }) });
    return { status: res.statusCode, body: res.json<T & { code?: string; message?: string }>() };
  };
  const create = (payload: object = { source_chain: "base_sepolia", amount_usdc: "25", reference: "fund-1" }, token = employer) =>
    call<FundingBody>("POST", "/v1/funding/cctp", token, payload);
  const read = (id: string) => call<FundingBody>("GET", `/v1/funding/cctp/${id}`, employer);
  /** One worker pass, then the clock past any backoff. */
  const tick = async () => {
    await h.funding.syncDue();
    h.clock.offsetMs += 121_000;
  };
  /** The message Circle would attest for this intent's burn. */
  const attest = (f: FundingBody, o: { feeExecuted?: bigint; nonce?: `0x${string}`; tweak?: (m: BurnMessageV2) => BurnMessageV2 } = {}) => {
    const intent = buildEvmBurnIntent({ sourceChain: "base_sepolia", intentId: f.id, amount: 25_000_000n, maxFee: 500n, treasury: f.treasury });
    const message = mockBurnMessage(intent, { nonce: o.nonce ?? NONCE, feeExecuted: o.feeExecuted ?? 300n, ...(o.tweak ? { tweak: o.tweak } : {}) });
    h.attestations.answers.set(f.burn_tx_hash ?? BURN, { state: "complete", message, attestation: `0x${"5a".repeat(130)}` });
    return message;
  };
  async function burned(reference = "fund-1"): Promise<FundingBody> {
    const made = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const linked = await call<FundingBody>("POST", `/v1/funding/cctp/${made.body.id}/burn`, employer, { tx_hash: BURN.toUpperCase().replace("0X", "0x") });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    return linked.body;
  }

  it("creates an intent whose burn mints to Circle's forwarder and forwards to the treasury", async () => {
    const res = await create();
    expect(res.status).toBe(201);
    const f = res.body;
    expect(f).toMatchObject({
      status: "pending",
      reference: "fund-1",
      source_chain: "base_sepolia",
      source_domain: 6,
      destination_domain: 27,
      amount_usdc: "25.00",
      max_fee_usdc: "0.0005",
      treasury: h.registry.treasury.publicKey(),
      burn_tx_hash: null,
      credit_usdc: null,
      receive_tx_url: null,
    });
    expect(f.burn).toMatchObject({ chain_id: 84532, usdc: SOURCES.base_sepolia.usdc, token_messenger: SOURCES.base_sepolia.tokenMessengerV2, min_finality_threshold: 2000 });
    expect(f.burn.mint_recipient).toBe(f.burn.destination_caller);
    expect(f.burn.transactions.map((t) => [t.step, t.to])).toEqual([
      ["approve", SOURCES.base_sepolia.usdc],
      ["deposit_for_burn_with_hook", SOURCES.base_sepolia.tokenMessengerV2],
    ]);
    const hook = parseForwarderHookData(hexToBytes(f.burn.hook_data));
    expect(hook.forwardRecipient).toBe(h.registry.treasury.publicKey());
    expect(new TextDecoder().decode(hook.payload)).toBe(`payline:${f.id}`);
    expect((await read(f.id)).body).toEqual(f);
  });

  it("returns the same intent for the same reference and refuses a reused one", async () => {
    const first = await create();
    const again = await create();
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const other = await create({ source_chain: "base_sepolia", amount_usdc: "26", reference: "fund-1" });
    expect(other).toMatchObject({ status: 409, body: { code: "reference_used" } });
    const chain = await create({ source_chain: "ethereum_sepolia", amount_usdc: "25", reference: "fund-1" });
    expect(chain).toMatchObject({ status: 409, body: { code: "reference_used" } });
    const list = await call<{ data: FundingBody[] }>("GET", "/v1/funding/cctp", employer);
    expect(list.body.data.map((f) => f.id)).toEqual([first.body.id]);
  });

  it("refuses bad amounts and chains", async () => {
    for (const amount_usdc of ["0", "0.0005", "-1", "1.0000001", "abc", "1000000.000001"]) {
      expect((await create({ source_chain: "base_sepolia", amount_usdc, reference: `r-${amount_usdc}` })).body.code, amount_usdc).toBe("invalid_amount");
    }
    expect((await create({ source_chain: "solana_devnet", amount_usdc: "5", reference: "r" })).status).toBe(400);
    expect((await create({ source_chain: "base_sepolia", amount_usdc: "5", reference: "   " })).status).toBe(400);
  });

  it("sends anyone else's USDC to their own passkey wallet, never an address they name", async () => {
    const person = await h.stellarToken(Keypair.random());
    const none = await create(undefined, person);
    expect(none.status).toBe(404);
    expect(none.body.message).toMatch(/create your passkey wallet first/);
    const userId = (await call<{ id: string }>("GET", "/v1/me", person)).body.id;
    const wallet = "CDBFRD6TQJ23JGSUW7YI7JHVVQTN6SSQ4CIWMXZN6NKGYUMBNATC4O6T";
    await h.db.query("insert into passkey_wallets (user_id, contract_id, credential_id, public_key, status) values ($1, $2, $3, $4, 'ready')", [userId, wallet, "c".repeat(20), `04${"ab".repeat(64)}`]);
    const made = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "mine", treasury: h.registry.treasury.publicKey() }, person);
    expect(made.status).toBe(400);
    const mine = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "mine" }, person);
    expect(mine.status).toBe(201);
    expect(mine.body.treasury).toBe(wallet);
    expect(parseForwarderHookData(hexToBytes(mine.body.burn.hook_data)).forwardRecipient).toBe(wallet);
  });

  it("hides other organizations' intents", async () => {
    const stranger = await h.stellarToken(Keypair.random());
    const made = await create();
    expect((await call("GET", `/v1/funding/cctp/${made.body.id}`, stranger)).status).toBe(404);
    expect((await call("POST", `/v1/funding/cctp/${made.body.id}/burn`, stranger, { tx_hash: BURN })).status).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/v1/funding/cctp/${made.body.id}` })).statusCode).toBe(401);
  });

  it("links one burn per intent and one intent per burn", async () => {
    const f = await burned();
    expect(f.burn_tx_hash).toBe(BURN);
    expect(f.burn_tx_url).toBe(`https://sepolia.basescan.org/tx/${BURN}`);
    expect((await call<FundingBody>("POST", `/v1/funding/cctp/${f.id}/burn`, employer, { tx_hash: BURN })).status).toBe(200);
    const other = `0x${"2b".repeat(32)}`;
    expect((await call("POST", `/v1/funding/cctp/${f.id}/burn`, employer, { tx_hash: other })).body).toMatchObject({ code: "burn_already_linked" });
    const second = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "fund-2" });
    expect((await call("POST", `/v1/funding/cctp/${second.body.id}/burn`, employer, { tx_hash: BURN })).body).toMatchObject({ code: "burn_already_linked" });
    expect((await call("POST", `/v1/funding/cctp/${second.body.id}/burn`, employer, { tx_hash: "0x1234" })).status).toBe(400);
  });

  it("waits for the attestation, relays it, and credits only once Stellar confirms", async () => {
    const f = await burned();
    await tick();
    expect(h.attestations.asked).toEqual([`6:${BURN}`]);
    expect((await read(f.id)).body.status).toBe("pending");

    h.attestations.answers.set(BURN, { state: "pending", detail: "pending_confirmations" });
    await tick();
    expect((await read(f.id)).body.status).toBe("pending");

    const message = attest(f);
    await tick();
    const attested = (await read(f.id)).body;
    expect(attested).toMatchObject({ status: "attested", cctp_nonce: NONCE, fee_executed_usdc: "0.0003", credit_usdc: "24.9997", receive_tx_url: null });

    // The worker relays: prepares mint_and_forward with Circle's message and attestation, stores it, then sends it.
    await tick();
    expect(h.receiver.prepared).toHaveLength(1);
    expect(h.receiver.prepared[0]?.message).toBe(message);
    expect(h.receiver.sent).toEqual([`envelope-${h.receiver.prepared[0]?.hash}`]);
    const sent = (await read(f.id)).body;
    expect(sent.status).toBe("attested");
    expect(sent.receive_tx_hash).toBe(h.receiver.prepared[0]?.hash);

    // Not on the ledger yet: sent again within its time bounds, never rebuilt.
    await h.funding.syncDue();
    h.clock.offsetMs += 6_000;
    await h.funding.syncDue();
    expect(h.receiver.prepared).toHaveLength(1);
    expect(h.receiver.sent.length).toBeGreaterThan(1);
    expect((await read(f.id)).body.status).toBe("attested");

    h.receiver.statuses.set(sent.receive_tx_hash ?? "", { state: "success", ledger: 4242 });
    h.clock.offsetMs += 61_000;
    await tick();
    const done = (await read(f.id)).body;
    expect(done).toMatchObject({ status: "received", received_ledger: 4242, credit_usdc: "24.9997" });
    expect(done.receive_tx_url).toBe(`https://stellar.expert/explorer/testnet/tx/${sent.receive_tx_hash}`);
    expect(done.received_at).not.toBeNull();

    // Finished: the worker leaves it alone.
    const asked = h.attestations.asked.length;
    await tick();
    expect(h.attestations.asked).toHaveLength(asked);
    expect(h.receiver.prepared).toHaveLength(1);
  });

  it("rebuilds the receive transaction once the stored one has expired unseen", async () => {
    const f = await burned();
    attest(f);
    await tick();
    await tick();
    expect(h.receiver.prepared).toHaveLength(1);
    h.clock.offsetMs += 200_000;
    await h.funding.syncDue();
    expect(h.receiver.prepared).toHaveLength(2);
    expect((await read(f.id)).body.receive_tx_hash).toBe(h.receiver.prepared[1]?.hash);
  });

  it.each<[string, (m: BurnMessageV2) => BurnMessageV2]>([
    ["destination_domain", (m) => ({ ...m, destinationDomain: 6 })],
    ["mint_recipient", (m) => ({ ...m, body: { ...m.body, mintRecipient: `0x${"11".repeat(32)}` } })],
    ["amount", (m) => ({ ...m, body: { ...m.body, amount: 24_000_000n } })],
    [
      "forward_recipient",
      (m) => {
        const other = buildEvmBurnIntent({ sourceChain: "base_sepolia", intentId: "x", amount: 1_000_000n, maxFee: 500n, treasury: Keypair.random().publicKey() });
        return { ...m, body: { ...m.body, hookData: hexToBytes(other.hookData) } };
      },
    ],
  ])("fails without relaying when the attested message's %s is off", async (field, tweak) => {
    const f = await burned();
    attest(f, { tweak });
    await tick();
    const failed = (await read(f.id)).body;
    expect(failed.status).toBe("failed");
    expect(failed.failure?.code).toBe("message_mismatch");
    expect(failed.failure?.message).toContain(field);
    await tick();
    expect(h.receiver.prepared).toHaveLength(0);
  });

  it("fails a fee over the intent's maximum", async () => {
    const f = await burned();
    attest(f, { feeExecuted: 501n });
    await tick();
    expect((await read(f.id)).body.failure?.code).toBe("message_mismatch");
  });

  it("refuses to link one CCTP nonce to two intents", async () => {
    const first = await burned("fund-1");
    attest(first);
    await tick();
    const made = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "fund-2" });
    const hash = `0x${"3c".repeat(32)}`;
    await call("POST", `/v1/funding/cctp/${made.body.id}/burn`, employer, { tx_hash: hash });
    // A forged answer that reuses the first message's nonce for the second intent.
    const intent = buildEvmBurnIntent({ sourceChain: "base_sepolia", intentId: made.body.id, amount: 25_000_000n, maxFee: 500n, treasury: made.body.treasury });
    h.attestations.answers.set(hash, { state: "complete", message: mockBurnMessage(intent, { nonce: NONCE }), attestation: "0x00" });
    await tick();
    expect((await read(made.body.id)).body).toMatchObject({ status: "failed", failure: { code: "nonce_used" } });
    expect((await read(first.id)).body.status).not.toBe("failed");
  });

  it("fails a burn transaction that holds more than one message", async () => {
    const f = await burned();
    h.attestations.answers.set(BURN, { state: "ambiguous", count: 2 });
    await tick();
    expect((await read(f.id)).body.failure?.code).toBe("ambiguous_burn");
  });

  it("fails when the forwarder refuses or the receive transaction fails", async () => {
    const refused = await burned("fund-1");
    attest(refused);
    await tick();
    h.receiver.refuse = "nonce already used";
    await tick();
    const r = (await read(refused.id)).body;
    expect(r).toMatchObject({ status: "failed", failure: { code: "receive_refused" }, receive_tx_url: null });
    expect(r.failure?.message).toContain("check its balance");

    h.receiver.refuse = null;
    const made = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "fund-2" });
    const hash = `0x${"4d".repeat(32)}`;
    const linked = (await call<FundingBody>("POST", `/v1/funding/cctp/${made.body.id}/burn`, employer, { tx_hash: hash })).body;
    attest(linked, { nonce: `0x${"8f".repeat(32)}` });
    await tick();
    await tick();
    const sent = (await read(linked.id)).body;
    h.receiver.statuses.set(sent.receive_tx_hash ?? "", { state: "failed", detail: "txFailed" });
    await tick();
    expect((await read(linked.id)).body).toMatchObject({ status: "failed", failure: { code: "receive_failed" }, receive_tx_url: null });
  });

  it("refuses a transfer to an account that can't hold USDC, and retries a refused mint once it can", async () => {
    // The trustline went away after the burn (or was never there for an older intent): the mint is refused.
    const f = await burned();
    const account = f.treasury;
    h.registry.noTrustline.add(account);
    const early = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "fund-early" });
    expect(early.status).toBe(422);
    expect(early.body).toMatchObject({ code: "account_not_ready", message: expect.stringContaining("trustline") as unknown });
    h.registry.noTrustline.delete(account);
    attest(f);
    await tick();
    h.receiver.refuse = "HostError: Error(Contract, #13)";
    await tick();
    expect((await read(f.id)).body.failure?.code).toBe("receive_refused");

    // Still no trustline: the retry is refused and the intent stays failed.
    h.registry.noTrustline.add(account);
    expect((await call("POST", `/v1/funding/cctp/${f.id}/retry`, employer)).body).toMatchObject({ code: "account_not_ready" });
    expect((await read(f.id)).body.status).toBe("failed");

    // Trustline added: the retry relays the same attested message and it lands.
    h.registry.noTrustline.delete(account);
    h.receiver.refuse = null;
    const again = await call<FundingBody>("POST", `/v1/funding/cctp/${f.id}/retry`, employer);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ status: "attested", failure: null });
    await tick();
    expect(h.receiver.sent).toHaveLength(1);

    // Only a refused mint can be retried, and another organization's intent is not found.
    expect((await call("POST", `/v1/funding/cctp/${f.id}/retry`, employer)).body).toMatchObject({ code: "funding_not_retryable" });
    const stranger = await h.stellarToken(Keypair.random());
    expect((await call("POST", `/v1/funding/cctp/${f.id}/retry`, stranger)).body).toMatchObject({ code: "not_found" });
  });

  it("keeps waiting while Circle or Stellar is unreachable", async () => {
    const f = await burned();
    h.attestations.down = true;
    await tick();
    expect((await read(f.id)).body.status).toBe("pending");
    h.attestations.down = false;
    attest(f);
    await tick();
    h.receiver.down = true;
    await tick();
    expect((await read(f.id)).body).toMatchObject({ status: "attested", receive_tx_hash: null });
    h.receiver.down = false;
    await tick();
    expect(h.receiver.sent).toHaveLength(1);
  });

  it("backs off while Circle has no attestation, and gives up a day after the burn was linked", async () => {
    const f = await burned();
    const next = async () =>
      (await h.db.query<{ next_check_at: Date; checks: number }>("select next_check_at, checks from funding_intents where id = $1", [f.id])).rows[0];
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const now = Date.now() + h.clock.offsetMs;
      await h.funding.syncDue();
      delays.push(Math.round(((await next())?.next_check_at.getTime() ?? 0) - now) / 1000);
      h.clock.offsetMs += 121_000;
    }
    // 5 s doubling to two minutes, by the number of checks, instead of every 5 s for ever.
    expect(delays.map((d) => Math.round(d))).toEqual([5, 10, 20, 40, 80, 120, 120]);
    expect(h.attestations.asked).toHaveLength(7);

    h.clock.offsetMs += 24 * 60 * 60_000;
    await h.funding.syncDue();
    expect((await read(f.id)).body).toMatchObject({ status: "failed", failure: { code: "attestation_timeout" } });
    const calls = h.attestations.asked.length;
    h.clock.offsetMs += 121_000;
    await h.funding.syncDue();
    expect(h.attestations.asked).toHaveLength(calls);
  });

  it("caps the intents an organization has in progress at once", async () => {
    for (let i = 0; i < 10; i++) expect((await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: `cap-${i}` })).status).toBe(201);
    const over = await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "cap-10" });
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({ code: "too_many_funding_intents" });
    // A repeat of an existing reference is still answered.
    expect((await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "cap-3" })).status).toBe(200);
    // One that ended frees a place; so does one with no burn after a day.
    await h.db.query("update funding_intents set status = 'failed', failure_code = 'message_mismatch', failure_message = 'x' where reference = 'cap-0'");
    expect((await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "cap-10" })).status).toBe(201);
    await h.db.query("update funding_intents set created_at = now() - interval '25 hours' where reference = 'cap-1'");
    expect((await create({ source_chain: "base_sepolia", amount_usdc: "25", reference: "cap-11" })).status).toBe(201);
  });

  it("builds a message the decoder reads back as Circle's layout", () => {
    const intent = buildEvmBurnIntent({ sourceChain: "base_sepolia", intentId: "fi_1", amount: 5_000_000n, maxFee: 500n, treasury: Keypair.random().publicKey() });
    const m = decodeBurnMessageV2(mockBurnMessage(intent, { nonce: NONCE }));
    expect(m).toMatchObject({ sourceDomain: 6, destinationDomain: 27, nonce: NONCE, minFinalityThreshold: 2000 });
    expect(m.destinationCaller).toBe(intent.destinationCaller);
    expect(intent.mintRecipient).toBe(intent.destinationCaller);
    expect(STELLAR_TESTNET.cctpForwarder).toMatch(/^C/);
  });
});
