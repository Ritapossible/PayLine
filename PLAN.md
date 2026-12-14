# Payline build plan

Solo build for Stellar Hacks: Full Orbit. Must-haves are done by 24 December, agents follow, and we submit on 28 December (deadline 29 December 2026, 20:00 UTC).

## What we're building (MoSCoW)

| Feature | Priority | Notes |
|---|---|---|
| Soroban payee registry (split, bank, owner) | Must | Owner signs every change |
| Atomic payroll run (`run_payroll`) | Must | One call pays every leg and writes every receipt |
| Exact-naira legs from firm SEP-38 quotes | Must | Payee receives a fixed naira amount |
| Rate receipt on-chain + public receipt page | Must | Executed rate, CBN rate, gap in bps, fee |
| Employer dashboard | Must | Fund, set amounts, preview, sign |
| Payee app with passkey wallet | Must | Set split and bank, see payslips |
| Name check before saving a bank account | Must | Resolve the account holder's name |
| x402 "pay a bank in naira" endpoint | Should | Agents as payers |
| Agents as payees with an owner | Should | Same contract rule, owner signs |
| Naira in to USDC treasury | Could | Deposit account per top-up |
| Post-quantum (ML-DSA) treasury signer | Stretch | Only if confirmed on testnet |

## Step by step

### Step 0: Setup and day-1 checks (14 Dec) · **done 14 Dec, except the bank sandbox**
- [x] Monorepo: pnpm workspaces, strict TypeScript, ESLint, Vitest, CI
- [x] `@payline/shared`: 7-decimal money, split and rate/gap math with 19 unit tests
- [x] Testnet accounts: treasury (2,000 USDC), anchor (1,000 USDC float), settler, created by `pnpm setup:testnet`. USDC is bought with friendbot XLM on the testnet DEX, so no faucet is needed.
- [x] Passkey wallets: **`smart-account-kit`** (stellar org, OpenZeppelin smart accounts, same Stellar SDK 17)
- [x] x402 facilitator: **x402.org** (supports `stellar:testnet`, fees sponsored, no key). OpenZeppelin Channels needs a key; kept as an option.
- [x] Measured payees per call: **66** on testnet (see below)
- [ ] Paystack test mode: blocked until a test secret key is added to the environment. Public bank list already works without a key.
- [ ] Confirm the judging criteria on the DoraHacks page (it blocks automated reads)

**Per-call limit (measured).** `contracts/payroll_bench` does the same per-payee work as `run_payroll`. `pnpm bench:limit` binary-searched with real testnet transactions: 66 payees succeed ([tx](https://stellar.expert/explorer/testnet/tx/00fa8e6900c205dce5afa7e481cf06c4c1388dfd4b3d03b4386124baf4b1ccfa)) and 67 fail. The binding limit is the **16,384-byte event budget per transaction**: each USDC transfer emits about 248 bytes. CPU use at 66 payees is about 39M instructions, well under its limit.

Consequences for the contract:
- Receipts are written to storage and **not** emitted as one event per payee; one compact `run` event summarises each call. Per-payee events would halve capacity.
- Naira legs are summed into **one** transfer to the anchor per call.
- Production calls are capped at **50 payees** for headroom; larger payrolls use several calls under one run id.

### Step 1: Contract and tests (15-17 Dec), Must
- [ ] `payline_registry`: `init`, `add_payee`, `set_destination`, `remove_payee`, `run_payroll`, `mark_bank_paid`, getters
- [ ] Tests: owner changes a destination; admin change refused; splits not totalling 10000 refused; agent key cannot redirect its own pay; receipt written once and never overwritten; repeated run id refused; change during an open run applies next run
- [ ] Deploy to testnet; contract ID in README

### Step 2: Sandbox anchor and Paystack (17-19 Dec), Must
- [ ] SEP-10 login, SEP-38 `GET /prices`, `POST /quote`, `GET /quote/:id`
- [ ] Quote engine: public USDT/NGN market rate plus a stated spread; firm quotes last 5 minutes
- [ ] Watcher: USDC deposit with quote id, then Paystack test transfer, then `mark_bank_paid`
- [ ] Refund path to the payee's own wallet

### Step 3: Engine and rate receipts (20-21 Dec), Must
- [ ] Daily CBN reference rate fetch with date, URL and page hash
- [ ] Split, quote, gap math in `packages/shared` with unit tests
- [ ] One `run_payroll` pays 4 payees and writes 4 receipts

### Scope freeze (22 Dec)
No new features after this point. Only must-haves and fixes.

### Step 4: Web app and payslips (22-24 Dec), Must
- [ ] Employer: treasury balance, payees, amounts, preview with quote timers, sign
- [ ] Payee: passkey wallet, split, bank account with name check, payslips
- [ ] Public receipt page read from chain
- [ ] The label "Live Stellar Testnet settlement · sandbox bank payout" on every naira screen

### Step 5: x402 gateway and agents (25-26 Dec), Should
- [ ] `POST /v1/payouts` with 402, sign, retry, settle
- [ ] Caps per agent wallet and idempotency reference
- [ ] Agent demo script
- [ ] Agent payee "Support Agent" owned by Ada, paid by her split

### Step 6: Deploy, README, video (27-28 Dec)
- [ ] Web on Vercel, services on Railway or Pxxl
- [ ] README in the judges' order (see below), AGENTS.md, contract ID, example tx hashes
- [ ] Demo video under 3 minutes
- [ ] Check git history for secrets before submitting

### Step 7: Submit (28 Dec)

## Demo script (3 minutes)

1. **Setup (20 s).** The employer dashboard shows the USDC treasury and four payees: Ada (70% naira, 30% USDC), Tunde (100% naira), Chika (100% USDC) and "Support Agent", owned by Ada.
2. **Preview (30 s).** The founder clicks Run payroll. The preview shows each leg, the quoted rate, the CBN reference rate, the total USDC and the time left on each quote.
3. **One signature (20 s).** The founder signs once with a passkey. One Stellar transaction lands; the explorer shows every payment in it.
4. **Receipts (40 s).** Ada opens her payslip: naira received, rate, CBN rate, gap in bps, fee and transaction hash. The sandbox bank payout shows as paid. Support Agent's earnings went to Ada's split; the agent's own key cannot redirect them.
5. **The refusal (30 s).** The founder tries to change Ada's bank account. The contract rejects it because only Ada can sign that change.
6. **Agent pays a bank (40 s).** A script plays a third-party AI agent. It asks to pay ₦50,000 to a supplier, gets a 402 with a quote, signs, retries, and the supplier's receipt appears.

## README order (for judges)

1. What it does (one paragraph)
2. Who it's for
3. How to run (one command: `pnpm demo`)
4. Contract ID and example transaction hashes
5. What's finished and what's sandbox
6. Prior art and how Payline differs
7. Security rules
8. Regulation and the mainnet path

## Definition of done for the Must-haves
- A judge can open the live link, run a payroll for the seeded team, and see every payslip with a transaction hash.
- The owner-only refusal is shown both in a contract test and in the UI.
- Contract tests pass in CI.
- No secret is in the repo or its history.

## Risks and fallbacks

| Risk | Effect | Fallback |
|---|---|---|
| Soroban limits cap payees per call low | Big payrolls need many calls | Several calls under one run id; document the measured limit |
| Paystack test mode blocks name check or transfers | No sandbox bank leg | Flutterwave sandbox, else a clearly labelled mock bank |
| Passkey wallet library friction | Day lost on wallets | Freighter for the demo employer |
| x402 facilitator on testnet unreliable | Agent demo breaks | Our own facilitator, as in CarePurse V1 |
| Quote expires during signing | Run fails | 60-second buffer, visible timers, re-quote button |
| Scope creep | Core demo not polished | Scope freeze on 22 Dec; cut post-quantum, then naira in, then agent payees |
