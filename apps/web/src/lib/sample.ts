// Sample data for exploring the dashboard without a wallet or a running API.
// Every screen in sample mode carries a "Sample data" badge. Nothing here
// touches the network, and none of these accounts or hashes exist on-chain.

import type { PrivateProof } from "./private-proof";
import { bps, fromUnits, toUnits, USDC_DECIMALS } from "./money";
import type { BankAccountInput, DataSource, PayoutPage, PayrollLineInput } from "./source";
import type {
  ApiKey,
  Bank,
  DestinationInput,
  Me,
  PasskeyWallet,
  EmailInvite,
  ReceivedInvite,
  FaucetClaim,
  FundingIntent,
  FaucetState,
  WalletBalance,
  NewApiKey,
  NewWebhookEndpoint,
  Payee,
  PayrollLeg,
  PayrollRun,
  Payout,
  Payslip,
  PayslipDetail,
  PreparedTransaction,
  Quote,
  Receipt,
  RegisteredBankAccount,
  ResolvedAccount,
  Treasury,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEvent,
  PayoutSummary,
} from "./types";
import { SETTLEMENT_LABEL } from "./types";

const NETWORK = "stellar:testnet" as const;
const PASSPHRASE = "Test SDF Network ; September 2015";
const CONTRACT = "CSAMPLEPAYLINEREGISTRYXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX".slice(0, 56);
const REFERENCE_RATE = "1532.4100000";
const EXECUTED_RATE = "1517.0859000";
const GAP_BPS = 100;
const FEE_BPS = 50;
const REFERENCE_DATE = "2026-12-15";

/** A made-up address in the right shape (G + 55 base32 characters). */
function address(seed: string): string {
  const body = seed.toUpperCase().replace(/[^A-Z2-7]/g, "");
  return `G${(body + "SAMPLEADDRESS234567").repeat(4).slice(0, 55)}`;
}

function hash(seed: string): string {
  let h = 0x811c9dc5;
  let out = "";
  for (let round = 0; out.length < 64; round++) {
    for (const ch of `${seed}:${round}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out.slice(0, 64);
}

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function ahead(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const usdcUnits = (v: string) => toUnits(v, USDC_DECIMALS);
const usdcStr = (u: bigint) => fromUnits(u, USDC_DECIMALS);
/** USDC units x rate units (both 7 decimals) -> naira with 2 decimals, rounded down. */
function toNgn(usdcAmount: bigint, rate: string): string {
  const kobo = (usdcAmount * usdcUnits(rate)) / 10n ** 12n;
  return fromUnits(kobo, 2);
}
/** Naira -> USDC at the rate, rounded up so the bank leg is always covered. */
function toUsdc(amountNgn: string, rate: string): bigint {
  const kobo = toUnits(amountNgn, 2);
  const scaled = kobo * 10n ** 12n;
  const r = usdcUnits(rate);
  return (scaled + r - 1n) / r;
}
const feeOf = (gross: bigint) => (gross * BigInt(FEE_BPS) + 9_999n) / 10_000n;

/** Demo limits for the public demo page and its JSON endpoint. Sample data only. */
export const DEMO_LIMITS = { minNgn: "1000.00", maxNgn: "500000.00" } as const;

/**
 * A sample quote with no store, for the public demo and the agent JSON endpoint.
 * Plain integer maths with the sample rates; nothing touches the network.
 */
export function demoQuote(input: { bank_code: string; account_number: string; amount_ngn: string }) {
  const kobo = toUnits(input.amount_ngn, 2);
  if (kobo < toUnits(DEMO_LIMITS.minNgn, 2) || kobo > toUnits(DEMO_LIMITS.maxNgn, 2)) {
    throw new Error(`The demo takes ₦${Number(DEMO_LIMITS.minNgn).toLocaleString("en-NG")} to ₦${Number(DEMO_LIMITS.maxNgn).toLocaleString("en-NG")}.`);
  }
  if (!/^\d{10}$/.test(input.account_number)) throw new Error("Account numbers are 10 digits.");
  if (!BANKS.some((b) => b.code === input.bank_code)) throw new Error("Unknown bank code. GET /api/demo lists the demo banks.");
  const pay = toUsdc(input.amount_ngn, EXECUTED_RATE);
  const fee = feeOf(pay);
  return {
    sample: true,
    amount_ngn: input.amount_ngn,
    pay_usdc: usdcStr(pay),
    fee_usdc: usdcStr(fee),
    fee_bps: FEE_BPS,
    total_usdc: usdcStr(pay + fee),
    executed_rate: EXECUTED_RATE,
    reference_rate: REFERENCE_RATE,
    reference_date: REFERENCE_DATE,
    gap_bps: GAP_BPS,
    bank: { code: input.bank_code, name: bankName(input.bank_code), account_number: mask(input.account_number), account_name: nameFor(input.account_number) },
    network: NETWORK,
    settlement: SETTLEMENT_LABEL,
  };
}

/** The demo name check: sample names only, no bank is asked. */
export function demoResolve(input: { bank_code: string; account_number: string }) {
  if (!/^\d{10}$/.test(input.account_number)) throw new Error("Account numbers are 10 digits.");
  if (!BANKS.some((b) => b.code === input.bank_code)) throw new Error("Unknown bank code. GET /api/demo lists the demo banks.");
  return { sample: true, bank_code: input.bank_code, bank_name: bankName(input.bank_code), account_number: mask(input.account_number), account_name: nameFor(input.account_number), network: NETWORK };
}

export function demoBanks(): Bank[] {
  return BANKS;
}

const BANKS: Bank[] = [
  { code: "044", name: "Access Bank" },
  { code: "058", name: "Guaranty Trust Bank" },
  { code: "011", name: "First Bank of Nigeria" },
  { code: "033", name: "United Bank for Africa" },
  { code: "057", name: "Zenith Bank" },
  { code: "50211", name: "Kuda Microfinance Bank" },
  { code: "999992", name: "OPay" },
  { code: "100004", name: "Moniepoint MFB" },
];

const ACCOUNT_NAMES: Record<string, string> = {
  "0123456789": "ADAEZE OKAFOR",
  "2087654321": "TUNDE BAKARE",
  "0099887766": "LAGOS PRINT HUB LTD",
};

function bankName(code: string): string {
  return BANKS.find((b) => b.code === code)?.name ?? "Sandbox Bank";
}

function mask(accountNumber: string): string {
  return `******${accountNumber.slice(-4)}`;
}

function nameFor(accountNumber: string): string {
  return ACCOUNT_NAMES[accountNumber] ?? "CHIOMA NWOSU";
}

const TREASURY = address("treasury acme foods");
const ADA = address("ada okafor wallet");
const TUNDE = address("tunde bakare wallet");
const AGENT = address("ada support agent key");
const HALIMA = address("halima yusuf wallet");

function registered(code: string, accountNumber: string): RegisteredBankAccount {
  return {
    bank_ref: hash(`${code}:${accountNumber}`),
    bank_code: code,
    bank_name: bankName(code),
    account_number: mask(accountNumber),
    account_name: nameFor(accountNumber),
    network: NETWORK,
  };
}

const ADA_BANK = registered("058", "0123456789");
const TUNDE_BANK = registered("057", "2087654321");

export const SAMPLE_LABELS: Record<number, string> = {
  1: "Adaeze Okafor",
  2: "Tunde Bakare",
  3: "Support Agent",
  4: "Halima Yusuf",
  5: "Research Agent",
};

/** In sample mode you see "My pay" as Adaeze, who owns two of the payees. */
export const SAMPLE_VIEWER = ADA;

interface Store {
  payees: Payee[];
  runs: PayrollRun[];
  payouts: Payout[];
  quotes: Map<string, Quote>;
  keys: ApiKey[];
  hooks: WebhookEndpoint[];
  txs: Map<string, PreparedTransaction>;
  balance: bigint;
  seq: number;
  banks: Map<string, RegisteredBankAccount>;
}

function legFor(payee: Payee, gross: bigint, chunk: number): PayrollLeg {
  const destination = payee.destination;
  const nairaBps = destination?.naira_bps ?? 0;
  const nairaLeg = (gross * BigInt(nairaBps)) / 10_000n;
  return {
    payee_id: payee.id,
    chunk,
    owner: payee.owner,
    kind: payee.kind,
    status: "awaiting_signature",
    naira_bps: nairaBps,
    gross_usdc: usdcStr(gross),
    naira_leg_usdc: usdcStr(nairaLeg),
    usdc_leg_usdc: usdcStr(gross - nairaLeg),
    fee_usdc: usdcStr(feeOf(gross)),
    amount_ngn: toNgn(nairaLeg, EXECUTED_RATE),
    executed_rate: nairaBps > 0 ? EXECUTED_RATE : null,
    gap_bps: nairaBps > 0 ? GAP_BPS : null,
    quote_id: nairaBps > 0 ? `qt_${hash(`${payee.id}:${gross}`).slice(0, 12)}` : null,
    quote_expires_at: nairaBps > 0 ? ahead(600) : null,
    usdc_wallet: destination?.usdc_wallet ?? payee.owner,
    bank_ref: destination?.bank_ref ?? "0".repeat(64),
    bank: destination?.bank ?? null,
    bank_reference: null,
    bank_transfer_id: null,
    refund_tx: null,
    failure: null,
  };
}

function runFrom(id: string, legs: PayrollLeg[], status: PayrollRun["status"], createdAt: string, txs: PreparedTransaction[]): PayrollRun {
  const sum = (pick: (l: PayrollLeg) => string, decimals = USDC_DECIMALS) =>
    fromUnits(
      legs.reduce((total, l) => total + toUnits(pick(l), decimals), 0n),
      decimals,
    );
  const gross = sum((l) => l.gross_usdc);
  const fee = sum((l) => l.fee_usdc);
  return {
    id,
    run_id: String(4_100_938_000 + Number(id.replace(/\D/g, "").slice(-3) || 0)),
    status,
    reference_rate: REFERENCE_RATE,
    reference_date: REFERENCE_DATE,
    reference_source: "CBN official rate (sandbox)",
    fee_bps: FEE_BPS,
    totals: {
      gross_usdc: gross,
      fee_usdc: fee,
      total_usdc: usdcStr(usdcUnits(gross) + usdcUnits(fee)),
      naira_leg_usdc: sum((l) => l.naira_leg_usdc),
      usdc_leg_usdc: sum((l) => l.usdc_leg_usdc),
      amount_ngn: sum((l) => l.amount_ngn, 2),
    },
    legs,
    transactions: txs,
    settlement: SETTLEMENT_LABEL,
    created_at: createdAt,
    network: NETWORK,
  } as PayrollRun;
}

function preparedTx(store: Store, kind: PreparedTransaction["kind"], source: string, extra: Partial<PreparedTransaction> = {}): PreparedTransaction {
  const id = `tx_${hash(`${kind}:${store.seq++}`).slice(0, 14)}`;
  const tx = {
    id,
    kind,
    status: "prepared",
    source,
    hash: hash(id),
    xdr: "AAAAAgAAAAD...sample...",
    network_passphrase: PASSPHRASE,
    sign_with: "transaction",
    max_time: ahead(300),
    ledger: null,
    url: null,
    error: null,
    error_code: null,
    payee_id: null,
    payroll_run_id: null,
    chunk: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    network: NETWORK,
    ...extra,
  } as PreparedTransaction;
  store.txs.set(id, tx);
  return tx;
}

function seed(): Store {
  const payees: Payee[] = [
    { id: 1, employer: TREASURY, owner: ADA, kind: "human", agent: null, status: "active", destination: { naira_bps: 7000, usdc_wallet: ADA, bank_ref: ADA_BANK.bank_ref, bank: ADA_BANK } },
    { id: 2, employer: TREASURY, owner: TUNDE, kind: "human", agent: null, status: "active", destination: { naira_bps: 10_000, usdc_wallet: TUNDE, bank_ref: TUNDE_BANK.bank_ref, bank: TUNDE_BANK } },
    { id: 3, employer: TREASURY, owner: ADA, kind: "agent", agent: AGENT, status: "active", destination: { naira_bps: 7000, usdc_wallet: ADA, bank_ref: ADA_BANK.bank_ref, bank: ADA_BANK } },
    { id: 4, employer: TREASURY, owner: HALIMA, kind: "human", agent: null, status: "invited", destination: null },
    { id: 5, employer: TREASURY, owner: ADA, kind: "agent", agent: address("ada research agent key"), status: "invited", destination: null },
  ] as Payee[];

  const store: Store = {
    payees,
    runs: [],
    payouts: [],
    quotes: new Map(),
    keys: [
      { id: "key_7Hq2", name: "Backend (staging)", hint: "pl_test_…9f2a", created_at: ago(60 * 24 * 3), last_used_at: ago(42), revoked_at: null, network: NETWORK },
      { id: "key_3Lm8", name: "Old laptop", hint: "pl_test_…11c0", created_at: ago(60 * 24 * 9), last_used_at: ago(60 * 24 * 6), revoked_at: ago(60 * 24 * 5), network: NETWORK },
    ] as ApiKey[],
    hooks: [
      { id: "we_51Kd", url: "https://api.acmefoods.ng/hooks/payline", events: ["payout.paid", "payout.refunded", "payroll_run.settled"], created_at: ago(60 * 24 * 2), disabled_at: null, network: NETWORK },
    ] as WebhookEndpoint[],
    txs: new Map(),
    balance: usdcUnits("48250.0000000"),
    seq: 1,
    banks: new Map([ADA_BANK, TUNDE_BANK].map((b) => [b.bank_ref, b])),
  };

  // Last month's completed run.
  const lastGross: [Payee, string][] = payees.slice(0, 3).map((p, i) => [p, ["1800.0000000", "1250.0000000", "150.0000000"][i] ?? "0.0000000"]);
  const lastLegs = lastGross.map(([p, g]) => legFor(p, usdcUnits(g), 0)).map(
    (leg, i): PayrollLeg => ({
      ...leg,
      status: "paid",
      quote_expires_at: null,
      bank_reference: leg.naira_bps > 0 ? `NIP${hash(`ref${i}`).slice(0, 18).toUpperCase()}` : null,
      bank_transfer_id: leg.naira_bps > 0 ? `bt_${hash(`legbt${i}`).slice(0, 10)}` : null,
    }),
  );
  const lastTx = preparedTx(store, "run_payroll", TREASURY, { status: "succeeded", ledger: 1_284_310, payroll_run_id: "run_0412", chunk: 0 });
  store.runs.push(runFrom("run_0412", lastLegs, "completed", ago(60 * 24 * 16), [lastTx]));

  // Payouts.
  const payout = (n: number, ngnAmount: string, status: Payout["status"], minutes: number, accountNumber: string, code: string, agent = false): Payout => {
    const pay = toUsdc(ngnAmount, EXECUTED_RATE);
    const fee = feeOf(pay);
    const id = `po_${hash(`payout${n}`).slice(0, 14)}`;
    const settled = status === "paid" || status === "settled" || status === "paying_bank";
    return {
      id,
      status,
      quote_id: `qt_${hash(`quote${n}`).slice(0, 12)}`,
      reference: agent ? `agent-inv-${2040 + n}` : `INV-${2040 + n}`,
      amount_ngn: ngnAmount,
      total_usdc: usdcStr(pay + fee),
      funding: { mode: "deposit", deposit_address: `M${TREASURY.slice(1, 48)}AAAAAAAAA${n}`.slice(0, 69), asset: "USDC", amount: usdcStr(pay + fee), funds_deadline: ago(minutes - 30) },
      refund_to: TREASURY,
      stellar_tx: settled ? hash(`deposit${n}`) : null,
      receipt: settled ? { contract_id: CONTRACT, tx: hash(`receipt${n}`), url: "#" } : null,
      refund_tx: status === "refunded" ? hash(`refund${n}`) : null,
      bank_reference: status === "paid" ? `NIP${hash(`bank${n}`).slice(0, 18).toUpperCase()}` : null,
      bank_transfer_id: status === "paid" ? `bt_${hash(`bt${n}`).slice(0, 10)}` : null,
      failure: status === "refunded" ? "The bank rejected the transfer: account dormant." : null,
      x402: agent ? { state: "settled", payer: AGENT, transaction: hash(`x402${n}`) } : null,
      settlement: SETTLEMENT_LABEL,
      created_at: ago(minutes),
      updated_at: ago(Math.max(0, minutes - 3)),
      network: NETWORK,
      // Sample-only, used by the receipt page.
      ...{ _bank: { code, accountNumber } },
    } as Payout;
  };
  store.payouts.push(
    payout(1, "50000.00", "paid", 18, "0099887766", "044", true),
    payout(2, "235000.00", "paid", 60 * 5, "0123456789", "058"),
    payout(3, "82500.00", "paying_bank", 9, "2087654321", "057"),
    payout(4, "12000.00", "refunded", 60 * 26, "0011223344", "033"),
    payout(5, "410000.00", "paid", 60 * 48, "0099887766", "044"),
  );
  return store;
}

let store: Store | null = null;
function db(): Store {
  store ??= seed();
  return store;
}

function bankOfPayout(p: Payout): { code: string; accountNumber: string } {
  return (p as Payout & { _bank?: { code: string; accountNumber: string } })._bank ?? { code: "044", accountNumber: "0099887766" };
}

function receiptOf(p: Payout): Receipt {
  const { code, accountNumber } = bankOfPayout(p);
  const total = usdcUnits(p.total_usdc);
  const pay = toUsdc(p.amount_ngn, EXECUTED_RATE);
  const settled = p.stellar_tx !== null;
  return {
    payout_id: p.id,
    status: p.status,
    reference: p.reference,
    amount_ngn: p.amount_ngn,
    pay_usdc: usdcStr(pay),
    fee_usdc: usdcStr(total - pay),
    total_usdc: p.total_usdc,
    executed_rate: EXECUTED_RATE,
    reference_rate: REFERENCE_RATE,
    reference_date: REFERENCE_DATE,
    reference_source: "CBN official rate (sandbox)",
    gap_bps: GAP_BPS,
    gap: "You received 1.00% fewer naira than the CBN rate",
    bank: { code, name: bankName(code), account_number: mask(accountNumber), account_name: nameFor(accountNumber) },
    bank_reference: p.bank_reference,
    stellar_tx: p.stellar_tx,
    receipt: p.receipt,
    refund_tx: p.refund_tx,
    settlement: SETTLEMENT_LABEL,
    on_chain: {
      contract_id: CONTRACT,
      payout_id: settled ? "1001" : null,
      call: settled ? "receipt(Payout(1001))" : null,
      checked_at: new Date().toISOString(),
      state: settled ? "verified" : "not_written",
      receipt: null,
      mismatches: [],
    },
    network: NETWORK,
  } as Receipt;
}

function payslipOf(run: PayrollRun, leg: PayrollLeg, index: number): Payslip {
  const tx = run.transactions[0];
  return {
    id: `ps_${run.id}_${leg.payee_id}`,
    payroll_run_id: run.id,
    run_id: run.run_id,
    payee_id: leg.payee_id,
    owner: leg.owner,
    kind: leg.kind,
    status: leg.status,
    gross_usdc: leg.gross_usdc,
    usdc_leg_usdc: leg.usdc_leg_usdc,
    usdc_wallet: leg.usdc_wallet,
    naira_bps: leg.naira_bps,
    naira_leg_usdc: leg.naira_leg_usdc,
    amount_ngn: leg.amount_ngn,
    executed_rate: leg.executed_rate,
    reference_rate: run.reference_rate,
    reference_date: run.reference_date,
    reference_source: run.reference_source,
    gap_bps: leg.gap_bps,
    gap: leg.gap_bps === null ? null : `You received ${bps(leg.gap_bps)} fewer naira than the CBN rate.`,
    fee_usdc: leg.fee_usdc,
    bank: leg.bank,
    bank_reference: leg.bank_reference,
    refund_tx: leg.refund_tx,
    failure: leg.failure,
    transaction: { hash: tx?.hash ?? hash(`run${index}`), ledger: tx?.ledger ?? null, url: "#" },
    settlement: SETTLEMENT_LABEL,
    created_at: run.created_at,
    network: NETWORK,
  } as Payslip;
}

/** An API-shaped refusal (code and status, like PaylineError) without pulling the SDK into /demo. */
class SampleRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const NO_PASSKEY = "Sample mode has no passkey wallet. Sign in with email or Google to make one.";

const SAMPLE_ONLY = "Sample mode is read-only. Sign in to change your account.";

export class SampleSource implements DataSource {
  readonly mode = "sample" as const;
  readonly labels = SAMPLE_LABELS;

  async me(): Promise<Me> {
    return {
      id: "usr_sample",
      created_at: ago(60 * 24 * 30),
      sign_in_methods: [{ provider: "stellar", subject: TREASURY, linked_at: ago(60 * 24 * 30) }],
      organization: { id: "org_sample", name: "Acme Foods (sample)", role: "owner", kind: "business" },
      email: "finance@acme.example",
      network: NETWORK,
    } as Me;
  }

  async setAccountKind(): Promise<Me> {
    throw new Error(SAMPLE_ONLY);
  }

  async renameOrganization(): Promise<Me> {
    throw new Error(SAMPLE_ONLY);
  }

  async verifyEmail(): Promise<Me> {
    return this.me();
  }

  async myInvites(): Promise<ReceivedInvite[]> {
    return [];
  }

  async emailInvites(): Promise<EmailInvite[]> {
    return [
      { id: "inv_sample1", email: "ngozi@example.com", name: "Ngozi", state: "ready", owner: "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP", sent_tx_id: null, created_at: ago(60 * 5) },
      { id: "inv_sample2", email: "emeka@example.com", name: "Emeka", state: "waiting_for_signup", owner: null, sent_tx_id: null, created_at: ago(60 * 30) },
    ];
  }

  async createEmailInvite(): Promise<EmailInvite> {
    throw new Error(SAMPLE_ONLY);
  }

  async cancelEmailInvite(): Promise<void> {
    throw new Error(SAMPLE_ONLY);
  }

  async sendEmailInvite(): Promise<PreparedTransaction> {
    throw new Error(SAMPLE_ONLY);
  }

  async privateProof(): Promise<PrivateProof> {
    throw new Error("Sample mode has no real receipts. Sign in and pay out once to prove your own.");
  }

  async signOut(): Promise<void> {}

  async signOutEverywhere(): Promise<void> {}

  async linkSignInMethod(): Promise<Me> {
    throw new Error("Sample mode has no account to link. Sign in to link email, Google or a wallet.");
  }

  async passkeyChallenge(): Promise<string> {
    throw new Error(NO_PASSKEY);
  }

  async createPasskeyWallet(): Promise<PasskeyWallet> {
    throw new Error(NO_PASSKEY);
  }

  async balances(): Promise<WalletBalance[]> {
    return [{ address: TREASURY, kind: "stellar_account", usdc: usdcStr(db().balance), xlm: "9871.3402100", url: "#" }];
  }

  async faucet(): Promise<FaucetState | null> {
    return null;
  }

  async createFunding(): Promise<FundingIntent> {
    throw new Error("Sample mode can't move real USDC. Sign in to add USDC from Base.");
  }

  async retryFunding(): Promise<FundingIntent> {
    throw new Error("Sample mode has no funding.");
  }

  async funding(): Promise<FundingIntent> {
    throw new Error("Sample mode has no funding.");
  }

  async fundings(): Promise<FundingIntent[]> {
    return [];
  }

  async linkFundingBurn(): Promise<FundingIntent> {
    throw new Error("Sample mode has no funding.");
  }

  async claimFaucet(): Promise<FaucetClaim> {
    throw new Error(NO_PASSKEY);
  }

  async passkeyWallet(): Promise<PasskeyWallet> {
    throw new Error(NO_PASSKEY);
  }

  async connectWalletRegistry(): Promise<PreparedTransaction> {
    throw new Error(NO_PASSKEY);
  }

  async setPasskeyWalletLimit(): Promise<PreparedTransaction> {
    throw new Error(NO_PASSKEY);
  }

  async fundPayout(): Promise<PreparedTransaction> {
    throw new Error(NO_PASSKEY);
  }

  async treasury(): Promise<Treasury> {
    return { account: TREASURY, usdc_balance: usdcStr(db().balance), usdc_ready: true, fee_bps: FEE_BPS, url: "#", network: NETWORK } as Treasury;
  }

  async banks(): Promise<Bank[]> {
    return BANKS;
  }

  async resolveAccount(input: BankAccountInput): Promise<ResolvedAccount> {
    await wait(450);
    if (!/^\d{10}$/.test(input.account_number)) throw new Error("Account numbers are 10 digits.");
    return { bank_code: input.bank_code, bank_name: bankName(input.bank_code), account_number: mask(input.account_number), account_name: nameFor(input.account_number), network: NETWORK } as ResolvedAccount;
  }

  async createQuote(input: BankAccountInput & { amount_ngn: string }): Promise<Quote> {
    await wait(500);
    const pay = toUsdc(input.amount_ngn, EXECUTED_RATE);
    const fee = feeOf(pay);
    const quote = {
      id: `qt_${hash(`${input.account_number}:${input.amount_ngn}:${Date.now()}`).slice(0, 12)}`,
      amount_ngn: input.amount_ngn,
      pay_usdc: usdcStr(pay),
      fee_usdc: usdcStr(fee),
      total_usdc: usdcStr(pay + fee),
      executed_rate: EXECUTED_RATE,
      reference_rate: REFERENCE_RATE,
      reference_date: REFERENCE_DATE,
      gap_bps: GAP_BPS,
      bank: { code: input.bank_code, name: bankName(input.bank_code), account_number: mask(input.account_number), account_name: nameFor(input.account_number) },
      expires_at: ahead(600),
      created_at: new Date().toISOString(),
      network: NETWORK,
      ...{ _accountNumber: input.account_number },
    } as Quote;
    db().quotes.set(quote.id, quote);
    return quote;
  }

  async createPayout(input: { quote_id: string; reference: string }): Promise<Payout> {
    await wait(400);
    const quote = db().quotes.get(input.quote_id);
    if (!quote) throw new Error("That quote has expired. Get a new one.");
    const existing = db().payouts.find((p) => p.reference === input.reference);
    if (existing) return existing;
    const n = db().payouts.length + 10;
    const payout = {
      id: `po_${hash(`new${n}`).slice(0, 14)}`,
      status: "awaiting_funds",
      quote_id: quote.id,
      reference: input.reference,
      amount_ngn: quote.amount_ngn,
      total_usdc: quote.total_usdc,
      funding: { mode: "deposit", deposit_address: `M${TREASURY.slice(1, 48)}AAAAAAAAAA${n}`.slice(0, 69), asset: "USDC", amount: quote.total_usdc, funds_deadline: ahead(1800) },
      refund_to: TREASURY,
      stellar_tx: null,
      receipt: null,
      refund_tx: null,
      bank_reference: null,
      bank_transfer_id: null,
      failure: null,
      x402: null,
      settlement: SETTLEMENT_LABEL,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      network: NETWORK,
      ...{ _bank: { code: quote.bank.code, accountNumber: (quote as Quote & { _accountNumber?: string })._accountNumber ?? "0099887766" } },
    } as Payout;
    db().payouts.unshift(payout);
    return payout;
  }

  async payout(id: string): Promise<Payout> {
    const found = db().payouts.find((p) => p.id === id);
    if (!found) throw new Error("No payout with that id.");
    return found;
  }

  async payouts(): Promise<PayoutPage> {
    return { data: [...db().payouts], next_cursor: null };
  }

  async payoutSummary(): Promise<PayoutSummary> {
    const paid = db().payouts.filter((p) => p.status === "paid");
    return { paid: { count: paid.length, amount_ngn: fromUnits(paid.reduce((t, p) => t + toUnits(p.amount_ngn, 2), 0n), 2) } };
  }

  async receipt(payoutId: string): Promise<Receipt> {
    return receiptOf(await this.payout(payoutId));
  }

  /** The newest agent payout, for the public receipt preview. */
  async sampleReceipt(): Promise<Receipt> {
    const agentPayout = db().payouts.find((p) => p.x402 !== null) ?? db().payouts[0];
    if (!agentPayout) throw new Error("No sample payouts.");
    return receiptOf(agentPayout);
  }

  async payees(): Promise<Payee[]> {
    return [...db().payees];
  }

  async invitePayee(input: { owner: string; kind: "human" | "agent"; agent?: string }): Promise<PreparedTransaction> {
    await wait(350);
    const s = db();
    const id = Math.max(...s.payees.map((p) => p.id)) + 1;
    s.payees.push({ id, employer: TREASURY, owner: input.owner, kind: input.kind, agent: input.agent ?? null, status: "invited", destination: null } as Payee);
    SAMPLE_LABELS[id] = input.kind === "agent" ? "New agent" : "New payee";
    return preparedTx(s, "invite_payee", TREASURY, { payee_id: id });
  }

  async removePayee(payeeId: number): Promise<PreparedTransaction> {
    await wait(300);
    const s = db();
    const payee = s.payees.find((p) => p.id === payeeId);
    if (!payee || payee.employer !== TREASURY) throw new SampleRefusal(404, "not_found", "no such payee");
    if (payee.status === "removed") throw new SampleRefusal(409, "payee_state", "this payee is already removed");
    payee.status = "removed";
    return preparedTx(s, "remove_payee", TREASURY, { payee_id: payeeId });
  }

  async reinvitePayee(payeeId: number): Promise<PreparedTransaction> {
    await wait(300);
    const s = db();
    const payee = s.payees.find((p) => p.id === payeeId);
    if (!payee || payee.employer !== TREASURY) throw new SampleRefusal(404, "not_found", "no such payee");
    if (payee.status !== "removed") throw new SampleRefusal(409, "payee_state", "only a removed payee can be invited back");
    payee.status = "invited";
    return preparedTx(s, "reinvite_payee", TREASURY, { payee_id: payeeId });
  }

  async registerBankAccount(input: BankAccountInput): Promise<RegisteredBankAccount> {
    await wait(400);
    if (!/^\d{10}$/.test(input.account_number)) throw new Error("Account numbers are 10 digits.");
    const account = registered(input.bank_code, input.account_number);
    db().banks.set(account.bank_ref, account);
    return account;
  }

  private destination(input: DestinationInput) {
    const bank = input.bank_ref && input.naira_bps > 0 ? (db().banks.get(input.bank_ref) ?? null) : null;
    if (input.naira_bps > 0 && !bank) throw new Error("Register the bank account first.");
    return { naira_bps: input.naira_bps, usdc_wallet: input.usdc_wallet, bank_ref: input.bank_ref ?? "0".repeat(64), bank };
  }

  async acceptInvite(payeeId: number, destination: DestinationInput): Promise<PreparedTransaction> {
    const s = db();
    const payee = s.payees.find((p) => p.id === payeeId);
    if (!payee) throw new Error("No such payee.");
    payee.status = "active";
    payee.destination = this.destination(destination) as Payee["destination"];
    return preparedTx(s, "accept_invite", payee.owner, { payee_id: payeeId });
  }

  async setDestination(payeeId: number, destination: DestinationInput): Promise<PreparedTransaction> {
    const s = db();
    const payee = s.payees.find((p) => p.id === payeeId);
    if (!payee) throw new Error("No such payee.");
    payee.destination = this.destination(destination) as Payee["destination"];
    return preparedTx(s, "set_destination", payee.owner, { payee_id: payeeId });
  }

  /**
   * The sample employer (the treasury account) asking to change a payee's
   * destination. The live API refuses this before building anything, with
   * this same answer, because the sample employer is not the payee's owner.
   */
  async employerSetDestination(payeeId: number): Promise<PreparedTransaction> {
    await wait(300);
    const payee = db().payees.find((p) => p.id === payeeId);
    if (!payee) throw new SampleRefusal(404, "not_found", "no such payee");
    if (payee.owner !== TREASURY) {
      throw new SampleRefusal(403, "forbidden", "only the payee's owner can choose where their pay goes; sign in with the owner's Stellar account");
    }
    throw new Error("The sample treasury owns this payee, so changing it isn't a redirect.");
  }

  async payrollRuns(): Promise<PayrollRun[]> {
    return [...db().runs];
  }

  async previewPayroll(lines: PayrollLineInput[]): Promise<PayrollRun> {
    await wait(600);
    const s = db();
    const legs = lines.map((line) => {
      const payee = s.payees.find((p) => p.id === line.payee_id);
      if (!payee || payee.status !== "active") throw new Error(`Payee ${line.payee_id} hasn't accepted the invite yet.`);
      return legFor(payee, usdcUnits(line.gross_usdc), 0);
    });
    const id = `run_${String(413 + s.runs.length).padStart(4, "0")}`;
    const tx = preparedTx(s, "run_payroll", TREASURY, { payroll_run_id: id, chunk: 0 });
    const run = runFrom(id, legs, "awaiting_signature", new Date().toISOString(), [tx]);
    s.runs.unshift(run);
    return run;
  }

  async payrollRun(id: string): Promise<PayrollRun> {
    const run = db().runs.find((r) => r.id === id);
    if (!run) throw new Error("No payroll run with that id.");
    return run;
  }

  async submitTransaction(id: string): Promise<PreparedTransaction> {
    await wait(1200);
    const s = db();
    const tx = s.txs.get(id);
    if (!tx) throw new Error("No such transaction.");
    tx.status = "succeeded";
    tx.ledger = 1_290_000 + s.seq;
    const run = tx.payroll_run_id ? s.runs.find((r) => r.id === tx.payroll_run_id) : undefined;
    if (run) {
      run.status = "completed";
      run.transactions = run.transactions.map((t) => (t.id === id ? tx : t));
      run.legs = run.legs.map((l, i) => ({ ...l, status: "paid", quote_expires_at: null, bank_reference: l.naira_bps > 0 ? `NIP${hash(`${run.id}${i}`).slice(0, 18).toUpperCase()}` : null }));
      s.balance -= usdcUnits(run.totals.total_usdc);
    }
    return tx;
  }

  async transaction(id: string): Promise<PreparedTransaction> {
    const tx = db().txs.get(id);
    if (!tx) throw new Error("No such transaction.");
    return tx;
  }

  async payslips(): Promise<Payslip[]> {
    return db()
      .runs.filter((r) => r.status === "completed")
      .flatMap((run, r) => run.legs.map((leg, i) => payslipOf(run, leg, r * 10 + i)));
  }

  async payslip(id: string): Promise<PayslipDetail> {
    const slip = (await this.payslips()).find((p) => p.id === id);
    if (!slip) throw new Error("No payslip with that id.");
    return {
      ...slip,
      on_chain: { contract_id: CONTRACT, call: `receipt(Payroll(${slip.run_id}, ${slip.payee_id}))`, state: "verified", receipt: null, mismatches: [] },
    } as PayslipDetail;
  }

  async apiKeys(): Promise<ApiKey[]> {
    return [...db().keys];
  }

  async createApiKey(name: string): Promise<NewApiKey> {
    await wait(300);
    const secret = `pl_test_${hash(`${name}${Date.now()}`).slice(0, 40)}`;
    const key = { id: `key_${hash(name).slice(0, 4)}`, name, hint: `pl_test_…${secret.slice(-4)}`, created_at: new Date().toISOString(), last_used_at: null, revoked_at: null, network: NETWORK } as ApiKey;
    db().keys.unshift(key);
    return { ...key, secret };
  }

  async revokeApiKey(id: string): Promise<ApiKey> {
    const key = db().keys.find((k) => k.id === id);
    if (!key) throw new Error("No such key.");
    key.revoked_at = new Date().toISOString();
    return key;
  }

  async webhookEndpoints(): Promise<WebhookEndpoint[]> {
    return db().hooks.filter((h) => h.disabled_at === null);
  }

  async createWebhookEndpoint(url: string, events?: WebhookEvent[]): Promise<NewWebhookEndpoint> {
    await wait(300);
    if (!url.startsWith("https://")) throw new Error("Webhook URLs must use https.");
    const hook = {
      id: `we_${hash(url).slice(0, 4)}`,
      url,
      events: events ?? ["payout.settled", "payout.paid", "payout.refunded", "payout.expired", "payout.needs_support", "payroll_run.settled"],
      created_at: new Date().toISOString(),
      disabled_at: null,
      network: NETWORK,
    } as WebhookEndpoint;
    db().hooks.unshift(hook);
    return { ...hook, secret: `whsec_${hash(`${url}${Date.now()}`).slice(0, 40)}` };
  }

  async deleteWebhookEndpoint(id: string): Promise<WebhookEndpoint> {
    const hook = db().hooks.find((h) => h.id === id);
    if (!hook) throw new Error("No such endpoint.");
    hook.disabled_at = new Date().toISOString();
    return hook;
  }

  async webhookDeliveries(id: string): Promise<WebhookDelivery[]> {
    const events: WebhookEvent[] = ["payout.paid", "payout.settled", "payroll_run.settled", "payout.refunded"];
    return events.map((event_type, i) => ({
      id: `wd_${hash(`${id}${i}`).slice(0, 8)}`,
      event_id: `evt_${hash(`evt${i}`).slice(0, 10)}`,
      event_type,
      status: i === 3 ? "failed" : "delivered",
      attempts: i === 3 ? 6 : 1,
      next_attempt_at: null,
      last_status: i === 3 ? 500 : 200,
      last_error: i === 3 ? "Your endpoint answered 500" : null,
      delivered_at: i === 3 ? null : ago(20 + i * 90),
      created_at: ago(20 + i * 90),
    })) as WebhookDelivery[];
  }
}
