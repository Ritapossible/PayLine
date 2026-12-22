/**
 * Seeds the demo team through the payroll API, the same calls the dashboard
 * and payee app make: the employer invites (or, on a registry whose admin is
 * not the treasury, the caller's `invite` signs the invite on chain with the
 * admin key, which the API never holds), each owner registers a bank
 * account and accepts with their own split, and each transaction is signed by
 * the right person's key. Safe to run again: payees that exist are reused, and
 * a destination is only changed (by its owner) when it differs from the plan.
 *
 * Kept free of process, files and network setup so a test can run it against
 * the API with an in-memory chain.
 */
import { TransactionBuilder, type Keypair } from "@stellar/stellar-sdk";

export type ApiCall = <T>(method: "GET" | "POST" | "PUT", path: string, token?: string, body?: unknown) => Promise<{ status: number; body: T }>;

export interface TeamMember {
  /** A label for logs and deploy/testnet.json, e.g. "ada". */
  readonly name: string;
  readonly owner: Keypair;
  readonly kind: "human" | "agent";
  /** The agent's own key, for an agent payee. It can never change where the pay goes. */
  readonly agent?: string;
  readonly nairaBps: number;
  readonly usdcWallet: string;
  /** Needed when `nairaBps` is above 0. */
  readonly bank?: { readonly bankCode: string; readonly accountNumber: string };
}

export interface SeededMember {
  readonly name: string;
  readonly payeeId: number;
  readonly kind: "human" | "agent";
  readonly owner: string;
  readonly agent: string | null;
  readonly nairaBps: number;
  readonly accountName: string | null;
  /** What this run did: nothing, or the transactions it landed. */
  readonly changes: readonly string[];
}

interface Prepared {
  id: string;
  kind: string;
  status: string;
  source: string;
  xdr: string;
  network_passphrase: string;
  url: string | null;
  error_code: string | null;
  payee_id: number | null;
}

interface Payee {
  id: number;
  owner: string;
  kind: "human" | "agent";
  agent: string | null;
  status: "invited" | "active" | "removed";
  destination: { naira_bps: number; usdc_wallet: string; bank_ref: string } | null;
}

const NO_BANK = "0".repeat(64);

export interface SeedOptions {
  readonly api: ApiCall;
  /** The treasury. On the development registry it is also the admin and signs invites through the API. */
  readonly employer: Keypair;
  /**
   * Invites a payee on chain with the registry's admin key, for a registry
   * whose admin is not the treasury (the hosted demo). Answers the new payee id.
   */
  readonly invite?: (payee: { readonly owner: string; readonly kind: "human" | "agent"; readonly agent: string | null }) => Promise<{ readonly payeeId: number; readonly url: string }>;
  readonly members: readonly TeamMember[];
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long to wait for a submitted transaction to land. */
  readonly landTimeoutMs?: number;
}

export async function seedDemoTeam(o: SeedOptions): Promise<SeededMember[]> {
  const log = o.log ?? (() => undefined);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fail: (message: string) => never = (message) => {
    throw new Error(`demo team seed failed: ${message}`);
  };

  const tokens = new Map<string, string>();
  const signIn = async (kp: Keypair): Promise<string> => {
    const cached = tokens.get(kp.publicKey());
    if (cached) return cached;
    const challenge = await o.api<{ transaction: string; network_passphrase: string }>("GET", `/v1/auth/stellar?account=${kp.publicKey()}`);
    if (challenge.status !== 200) fail(`sign-in challenge for ${kp.publicKey()} answered ${challenge.status}`);
    const tx = TransactionBuilder.fromXDR(challenge.body.transaction, challenge.body.network_passphrase);
    tx.sign(kp);
    const login = await o.api<{ token: string }>("POST", "/v1/auth/stellar", undefined, { transaction: tx.toXDR() });
    if (login.status !== 200) fail(`sign-in for ${kp.publicKey()} answered ${login.status}`);
    tokens.set(kp.publicKey(), login.body.token);
    return login.body.token;
  };

  /** Signs a prepared transaction unchanged with its source's key, sends it, and waits for it to land. */
  const signAndSend = async (label: string, token: string, signer: Keypair, t: Prepared): Promise<Prepared> => {
    if (t.source !== signer.publicKey()) fail(`${label}: prepared for ${t.source}, not ${signer.publicKey()}`);
    const tx = TransactionBuilder.fromXDR(t.xdr, t.network_passphrase);
    tx.sign(signer);
    const sent = await o.api<Prepared>("POST", `/v1/transactions/${t.id}/submit`, token, { envelope: tx.toXDR() });
    if (sent.status !== 200) fail(`${label}: submit answered ${sent.status} ${JSON.stringify(sent.body)}`);
    let now = sent.body;
    const deadline = Date.now() + (o.landTimeoutMs ?? 90_000);
    while (now.status === "submitting" || now.status === "pending") {
      if (Date.now() > deadline) fail(`${label}: still ${now.status}`);
      await sleep(3000);
      now = (await o.api<Prepared>("GET", `/v1/transactions/${t.id}`, token)).body;
    }
    if (now.status !== "succeeded") fail(`${label}: ${now.status} (${now.error_code ?? ""})`);
    log(`${label}: ${now.url ?? t.id}`);
    return now;
  };

  const prepared = async (label: string, method: "POST" | "PUT", path: string, token: string, body: unknown): Promise<Prepared> => {
    const r = await o.api<Prepared>(method, path, token, body);
    if (r.status !== 201 && r.status !== 200) fail(`${label} answered ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };

  const employer = await signIn(o.employer);
  // Anyone else sees an empty payee list, so check the key really is the employer's before inviting.
  const treasury = await o.api<{ account: string }>("GET", "/v1/treasury", employer);
  if (treasury.status !== 200) fail(`${o.employer.publicKey()} is not the registry's treasury (GET /v1/treasury answered ${treasury.status})`);
  const listed = await o.api<{ data: Payee[] }>("GET", "/v1/payees", employer);
  if (listed.status !== 200) fail(`listing payees answered ${listed.status} ${JSON.stringify(listed.body)}`);
  const existing = listed.body.data;
  const used = new Set<number>();
  const seeded: SeededMember[] = [];

  for (const m of o.members) {
    if (m.kind === "agent" && !m.agent) fail(`${m.name} is an agent payee and needs the agent's own key`);
    if (m.nairaBps > 0 && !m.bank) fail(`${m.name} takes naira and needs a bank account`);
    const changes: string[] = [];
    const owner = m.owner.publicKey();

    // 1. Invite, unless a payee for this owner (and agent) is already there.
    let payee = existing.find((p) => !used.has(p.id) && p.owner === owner && p.kind === m.kind && (m.kind === "human" || p.agent === m.agent) && p.status !== "removed");
    if (!payee) {
      let payeeId: number;
      if (o.invite) {
        const landed = await o.invite({ owner, kind: m.kind, agent: m.agent ?? null });
        log(`${m.name}: invite (admin signs on chain): ${landed.url}`);
        payeeId = landed.payeeId;
      } else {
        const invite = await prepared(`${m.name}: invite`, "POST", "/v1/payees", employer, { owner, kind: m.kind, ...(m.agent ? { agent: m.agent } : {}) });
        const landed = await signAndSend(`${m.name}: invite (employer signs)`, employer, o.employer, invite);
        if (typeof landed.payee_id !== "number") fail(`${m.name}: the invite did not report a payee id`);
        payeeId = landed.payee_id;
      }
      changes.push("invited");
      payee = { id: payeeId, owner, kind: m.kind, agent: m.agent ?? null, status: "invited", destination: null };
    }
    used.add(payee.id);

    // 2. The owner registers the bank account and sets the split.
    const ownerToken = await signIn(m.owner);
    let bankRef = NO_BANK;
    let accountName: string | null = null;
    if (m.nairaBps > 0 && m.bank) {
      const bank = await o.api<{ bank_ref: string; account_name: string }>("POST", "/v1/bank-accounts", ownerToken, {
        bank_code: m.bank.bankCode,
        account_number: m.bank.accountNumber,
      });
      if (bank.status !== 201) fail(`${m.name}: bank account answered ${bank.status} ${JSON.stringify(bank.body)}`);
      bankRef = bank.body.bank_ref;
      accountName = bank.body.account_name;
    }
    const destination = { naira_bps: m.nairaBps, usdc_wallet: m.usdcWallet, ...(bankRef === NO_BANK ? {} : { bank_ref: bankRef }) };
    if (payee.status === "invited") {
      // An invite made on chain may not be in the API's 30-second cache of contract reads yet.
      let accept: Prepared | null = null;
      for (let attempt = 0; accept === null; attempt++) {
        const r = await o.api<Prepared>("POST", `/v1/payees/${payee.id}/accept`, ownerToken, destination);
        if (r.status === 201 || r.status === 200) accept = r.body;
        else if (r.status === 404 && o.invite && attempt < 8) await sleep(5000);
        else fail(`${m.name}: accept answered ${r.status} ${JSON.stringify(r.body)}`);
      }
      await signAndSend(`${m.name}: accept (owner signs)`, ownerToken, m.owner, accept);
      changes.push("accepted");
    } else {
      const d = payee.destination;
      if (!d || d.naira_bps !== m.nairaBps || d.usdc_wallet !== m.usdcWallet || d.bank_ref !== bankRef) {
        const change = await prepared(`${m.name}: destination`, "PUT", `/v1/payees/${payee.id}/destination`, ownerToken, destination);
        await signAndSend(`${m.name}: destination (owner signs)`, ownerToken, m.owner, change);
        changes.push("destination changed");
      }
    }
    log(`${m.name}: payee ${payee.id}, ${m.nairaBps / 100}% naira${changes.length ? ` (${changes.join(", ")})` : ", already set up"}`);
    seeded.push({ name: m.name, payeeId: payee.id, kind: m.kind, owner, agent: m.agent ?? null, nairaBps: m.nairaBps, accountName, changes });
  }
  return seeded;
}
