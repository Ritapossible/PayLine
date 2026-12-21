import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hash2, holderOf, payoutSecret, publicSignals, receiptLeaf, receiptTag, TREE_DEPTH, zeros, type CircuitInput, type MerklePath, type Prover } from "@payline/zk";
import type { ChainReceipt } from "../src/chain-receipts.js";
import { decodePath, payoutIdOf } from "../src/chain-receipts.js";
import { ApiError } from "../src/errors.js";
import { claimBounds, leafReceiptOf, privateReceiptProof, type ReceiptTreeReader } from "../src/private-receipts.js";
import { bearer, harness, truncate, url, type Harness } from "./helpers.js";

const KEY = "k".repeat(40);
const PAYOUT = 1001n;

const paid: ChainReceipt = {
  grossUsdc: 363_324_439n,
  usdcLeg: 0n,
  nairaLegUsdc: 361_516_854n,
  ngnOut: 5_000_000n,
  executedRate: 13_830_613_830n,
  referenceRate: 13_970_317_000n,
  referenceDate: 20_261_214,
  gapBps: 100,
  oracleRate: null,
  feeUsdc: 1_807_585n,
  quoteId: "aq_1",
  bankRef: "07".repeat(32),
  status: "paid",
  bankReference: "API-TRANSFER-1",
  refundTx: null,
  ledger: 812_345,
};

const query = {
  rate_min: "1300",
  rate_max: "1400",
  max_gap_bps: "150",
  max_fee_usdc: "0.5",
  amount_ngn_min: "40000",
  amount_ngn_max: "60000",
  context: "0x2a",
};

/** A tree with this payout's leaf alone, at index 0. */
function treeWith(receipt: ChainReceipt, committed = true): ReceiptTreeReader & { leaf: bigint } {
  const leaf = receiptLeaf(leafReceiptOf(PAYOUT, receipt), holderOf(payoutSecret(KEY, PAYOUT)));
  const z = zeros();
  let root = leaf;
  for (let i = 0; i < TREE_DEPTH; i++) root = hash2(root, z[i] ?? 0n);
  const path: MerklePath = { index: 0, leaf, siblings: z.slice(0, TREE_DEPTH), root };
  return { leaf, payoutCommitment: () => Promise.resolve(committed ? 0 : null), path: () => Promise.resolve(path) };
}

/** Stands in for snarkjs: answers the public signals the circuit would, from its input. */
class FakeProver implements Prover {
  inputs: CircuitInput[] = [];
  constructor(private readonly tag: (input: CircuitInput) => bigint) {}
  prove(input: CircuitInput) {
    this.inputs.push(input);
    const n = (k: string) => BigInt(input[k] as string);
    const bounds = { rateMin: n("rate_min"), rateMax: n("rate_max"), referenceDate: Number(n("reference_date")), maxGapBps: Number(n("max_gap") - 2n ** 31n), maxFeeUsdc: n("max_fee_usdc"), ngnMin: n("ngn_min"), ngnMax: n("ngn_max"), context: n("context") };
    return Promise.resolve({
      proof: { pi_a: ["1", "2", "1"], pi_b: [["3", "4"], ["5", "6"], ["1", "0"]], pi_c: ["7", "8", "1"] },
      publicSignals: publicSignals(this.tag(input), n("root"), bounds).map(String),
    });
  }
}

describe("private-receipt proofs", () => {
  it("reads the claim in the API's units and fills in the receipt's date", () => {
    expect(claimBounds(query, paid)).toEqual({
      rateMin: 13_000_000_000n,
      rateMax: 14_000_000_000n,
      referenceDate: 20_261_214,
      maxGapBps: 150,
      maxFeeUsdc: 5_000_000n,
      ngnMin: 4_000_000n,
      ngnMax: 6_000_000n,
      context: 42n,
    });
    expect(() => claimBounds({ ...query, rate_min: "1500" }, paid)).toThrow(/rate_min is above rate_max/);
    expect(() => claimBounds({ ...query, context: "0x" + "f".repeat(64) }, paid)).toThrow(/field modulus/);
  });

  it("proves a paid, committed receipt and returns what verify_receipt_proof takes", async () => {
    const tree = treeWith(paid);
    const secret = payoutSecret(KEY, PAYOUT);
    const prover = new FakeProver(() => receiptTag(tree.leaf, secret));
    const out = await privateReceiptProof(PAYOUT, paid, query, { tree, prover, secretKey: KEY, contractId: "CREG" });
    expect(out.call).toBe("verify_receipt_proof");
    expect(out.claim).toMatchObject({ rate_min: "13000000000", reference_date: 20_261_214, max_gap_bps: 150, ngn_max: "6000000", context: "0x" + "2a".padStart(64, "0") });
    expect(out.claim.receipt_tag).toBe("0x" + receiptTag(tree.leaf, secret).toString(16).padStart(64, "0"));
    expect(out.proof.a).toHaveLength(128);
    expect(out.proof.b).toHaveLength(256);
    // Nothing that names the payee, the payout or the bank account leaves in the answer.
    const text = JSON.stringify(out);
    for (const secretish of [paid.bankRef ?? "", "API-TRANSFER-1", "aq_1", PAYOUT.toString(16).padStart(16, "0")]) expect(text).not.toContain(secretish);
    // The prover got the private inputs, the bank_ref split in two.
    expect(prover.inputs[0]?.["bank_hi"]).toBe(BigInt("0x" + "07".repeat(16)).toString());
  });

  it("refuses a claim the receipt does not meet, before proving", async () => {
    const tree = treeWith(paid);
    const prover = new FakeProver(() => 0n);
    await expect(privateReceiptProof(PAYOUT, paid, { ...query, max_gap_bps: "50" }, { tree, prover, secretKey: KEY, contractId: "CREG" })).rejects.toMatchObject({ code: "claim_not_provable" });
    expect(prover.inputs).toHaveLength(0);
  });

  it("refuses a receipt that is unpaid, not committed, or committed under another secret", async () => {
    const prover = new FakeProver(() => 0n);
    const o = (tree: ReceiptTreeReader, secretKey = KEY) => ({ tree, prover, secretKey, contractId: "CREG" });
    await expect(privateReceiptProof(PAYOUT, { ...paid, status: "settled" }, query, o(treeWith(paid)))).rejects.toMatchObject({ code: "receipt_not_paid" });
    await expect(privateReceiptProof(PAYOUT, paid, query, o(treeWith(paid, false)))).rejects.toMatchObject({ code: "receipt_not_committed" });
    await expect(privateReceiptProof(PAYOUT, paid, query, o(treeWith(paid), "z".repeat(40)))).rejects.toBeInstanceOf(ApiError);
  });

  it("refuses a prover whose public signals differ from the claim", async () => {
    const tree = treeWith(paid);
    await expect(privateReceiptProof(PAYOUT, paid, query, { tree, prover: new FakeProver(() => 1n), secretKey: KEY, contractId: "CREG" })).rejects.toThrow(/public signals/);
  });

  it("decodes receipt_path's (leaf, siblings, root)", () => {
    const siblings = Array.from({ length: TREE_DEPTH }, (_, i) => BigInt(i));
    expect(decodePath(3, [5n, siblings, 9n])).toEqual({ index: 3, leaf: 5n, siblings, root: 9n });
    expect(() => decodePath(3, [5n, siblings.slice(1), 9n])).toThrow(/siblings/);
  });
});

describe.skipIf(!url)("GET /v1/receipts/{id}/private-proof", () => {
  let h: Harness;
  let key: string;
  let tree: ReceiptTreeReader & { leaf: bigint } = treeWith(paid);
  let chainId = 0n;
  const prover = new FakeProver(() => receiptTag(tree.leaf, payoutSecret(KEY, chainId)));
  const tracked: ReceiptTreeReader = { payoutCommitment: (id) => tree.payoutCommitment(id), path: (i) => tree.path(i) };
  beforeAll(async () => {
    h = await harness({ privateProofs: { tree: tracked, prover, secretKey: KEY } });
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await truncate(h.db);
    h.anchor.reset();
    h.receipts.receipts.clear();
    const user = await h.privyToken("did:privy:employer01");
    key = (await h.app.inject({ method: "POST", url: "/v1/api-keys", headers: bearer(user), payload: { name: "server" } })).json<{ secret: string }>().secret;
  });

  /** A payout through the API with a paid, committed receipt on the fake chain. */
  async function committedPayout(committed = true) {
    const q = await h.app.inject({ method: "POST", url: "/v1/quotes", headers: bearer(key), payload: { amount_ngn: "50000", bank_code: "058", account_number: "0123456789" } });
    const p = await h.app.inject({ method: "POST", url: "/v1/payouts", headers: bearer(key), payload: { quote_id: q.json<{ id: string }>().id, reference: `inv-${committed ? "c" : "u"}-${Date.now()}` } });
    const payout = p.json<{ id: string; funding: { deposit_address: string } }>();
    chainId = payoutIdOf(payout.funding.deposit_address) ?? -1n;
    h.receipts.receipts.set(chainId, paid);
    const leaf = receiptLeaf(leafReceiptOf(chainId, paid), holderOf(payoutSecret(KEY, chainId)));
    const z = zeros();
    let root = leaf;
    for (let i = 0; i < TREE_DEPTH; i++) root = hash2(root, z[i] ?? 0n);
    tree = { leaf, payoutCommitment: () => Promise.resolve(committed ? 0 : null), path: () => Promise.resolve({ index: 0, leaf, siblings: z.slice(0, TREE_DEPTH), root }) };
    return payout.id;
  }
  const get = (id: string, q: Record<string, string>, token = key) =>
    h.app.inject({ method: "GET", url: `/v1/receipts/${id}/private-proof?${new URLSearchParams(q).toString()}`, headers: bearer(token) });

  it("returns a proof and claim for the organization's paid, committed payout", async () => {
    const id = await committedPayout();
    const r = await get(id, query);
    expect(r.statusCode).toBe(200);
    const body = r.json<{ call: string; network: string; claim: { rate_min: string; receipt_tag: string } }>();
    expect(body).toMatchObject({ call: "verify_receipt_proof", network: "stellar:testnet", claim: { rate_min: "13000000000" } });
    expect(r.body).not.toContain(id);
  });

  it("is scoped to the organization and checks the query", async () => {
    const id = await committedPayout();
    expect((await h.app.inject({ method: "GET", url: `/v1/receipts/${id}/private-proof?${new URLSearchParams(query).toString()}` })).statusCode).toBe(401);
    expect((await get(id, query, await h.privyToken("did:privy:stranger01"))).statusCode).toBe(404);
    expect((await get(id, { ...query, rate_min: "abc" })).json<{ code: string }>().code).toBe("invalid_request");
    const missing: Record<string, string> = { ...query };
    delete missing["amount_ngn_max"];
    expect((await get(id, missing)).statusCode).toBe(400);
  });

  it("names why a proof cannot be made", async () => {
    let id = await committedPayout(false);
    expect((await get(id, query)).json<{ code: string }>().code).toBe("receipt_not_committed");
    id = await committedPayout();
    expect((await get(id, { ...query, amount_ngn_min: "51000", amount_ngn_max: "60000" })).json<{ code: string }>()).toMatchObject({ code: "claim_not_provable" });
  });
});
