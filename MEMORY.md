# Payline memory

Every decision so far, in one place. Read this first. If a decision changes, update it here and say why.

## The product in one sentence

Payline pays people and AI agents from one USDC treasury on Stellar. Whoever owns a payee decides where the money goes, and every naira payout prints its rate against the CBN official rate.

- **Product name:** Payline ("Payday" was too common).
- **Hackathon:** Stellar Hacks: Full Orbit (DoraHacks). Submission window 14 to 29 December 2026, deadline **29 December 2026, 20:00 UTC**. We aim to submit on **28 December**.
- **Judging (from a third-party source, not yet confirmed on DoraHacks):** working product 30, innovation 25, market fit 25, code quality 20.
- **Team:** Ritapossible, solo build.
- **Network:** Stellar **testnet** only.

## Who uses it

| User | What they do in Payline | Why they care |
|---|---|---|
| Employer (founder, finance lead) | Funds the treasury, sets amounts, signs the payroll run | One signature, no P2P runs, a receipt per payee for the books |
| Employee or contractor | Sets their own naira/USDC split and bank account | Paid on time, part in dollars, nobody else can redirect their pay |
| Agent owner | Registers an agent as a payee and sets where its earnings go | Agent income lands in their bank or wallet under their control |
| Third-party AI agent | Pays a Nigerian bank account in naira through x402 | Reaches the naira banking system with one HTTP call |
| Accountant or auditor | Opens a receipt link | Checks the rate and fee on-chain without trusting us |

## Decisions

### Scope (MoSCoW)
- **Must:** Soroban payee registry, atomic payroll run, exact-naira legs from firm quotes, on-chain rate receipts with a public receipt page, employer dashboard, payee app with passkey wallet, bank account name check.
- **Should:** x402 "pay a bank in naira" endpoint (agents as payers); agents as payees with an owner.
- **Could:** naira in to the USDC treasury through a deposit account per top-up.
- **Stretch:** a post-quantum (ML-DSA) signer on the treasury smart account, only if it is confirmed live on testnet.
- **Cut order if time runs short:** post-quantum, then naira in, then agents as payees. The x402 payer endpoint stays.
- **Scope freeze:** 22 December. After that, only must-haves and fixes.

### Payroll run
- **One Soroban contract call, `run_payroll`, pays every leg and writes every receipt.** A Stellar transaction that calls a contract can hold only that one operation, so a classic batch of path payments could not write receipts in the same transaction.
- **Exact naira comes from a firm SEP-38 quote**, not a path payment. The anchor commits to a fixed naira amount for a fixed USDC amount before the employer signs.
- **No AI in the money path.** The engine is plain TypeScript.
- **7-decimal integer math** for USDC (`i128`). Rounding dust goes to the USDC leg.
- **Preview refuses to continue** if any quote expires within 60 seconds, and shows the time left on every quote.
- **Run ids are idempotent.** The contract refuses a second run with the same id.
- **Size:** target 25 payees per call; larger payrolls use several calls under one run id. Measure the real limit on day 1 and write it in the README.

### Destinations
- **Only a payee's owner can change where their money goes** (`require_auth` on the owner).
- For a human, the owner is the person. For an agent, the owner is its human or company; **the agent's own key cannot redirect its earnings.**
- The employer can add, remove and set amounts, but has **no function that changes a destination**.
- A destination change during an open run applies from the next run.
- Splits must total exactly 10000 bps.
- Only a **hash** of the bank account is on-chain. The readable account number stays in the anchor's database.

### Rate receipt
- Reference rate: the **CBN's published US dollar rate** for the day. Store the rate, its publication date, the source URL and a hash of the fetched page. Weekends and holidays use the latest published rate, and the receipt says which date it used.
- `gap_bps = (reference_rate - executed_rate) / reference_rate * 10000`. A positive gap means the payee got fewer naira than the reference.
- **The fee is never inside the rate.** It is a separate USDC amount on its own line.
- Receipts are **append-only**. Nobody can edit or delete them, including us.
- Trust note for the README: the contract records the reference rate Payline supplies; anyone can re-fetch the CBN page for that date and compare the hash. An on-chain naira oracle is future work.

### Naira rails (testnet)
- **Our own sandbox anchor** (`services/anchor`): SEP-10 login, SEP-38 quotes (`GET /prices`, `POST /quote`, `GET /quote/:id`), a payout watcher. Built to the Stellar spec so a licensed anchor can replace it.
- **Bank payout:** Paystack test mode (transfer recipients and transfers). **Fallback:** Flutterwave sandbox, then a clearly labelled mock bank.
- **Name check:** Paystack resolve-account. Test-mode limits get checked on day 1.
- **Testnet USDC:** Circle's testnet USDC on Stellar.
- **Failed bank payout:** USDC returns to the **payee's own wallet**, never to the employer.
- **Mainnet path (README only):** a licensed anchor that speaks SEP-38 and SEP-24 or SEP-31, or a naira stablecoin on Stellar. NGNC (Link) and cNGN are candidates, **unverified** for Stellar availability and liquidity.

### Agents
- **Payers:** `POST /v1/payouts` with `{ bank_code, account_number, amount_ngn, reference }`. The first call returns 402 with the USDC amount, pay-to address, quote id, expiry and the resolved account name. The agent signs, retries with `X-PAYMENT`, the facilitator settles, and only then does the anchor pay the bank.
- **Caps in code** per agent wallet: ₦50,000 a payment and ₦100,000 a day (sandbox values). `reference` is the idempotency key. Expired quotes are refused. Limits never go in an agent prompt.
- **Facilitator:** decide on day 1. First choice: an existing Stellar x402 facilitator (OpenZeppelin's is the one to check first). Fallback: our own facilitator, following the pattern proven in CarePurse V1.
- **Payees:** a payee of kind `Agent` has its own address and an `owner`. Its pay follows its owner's split.

### Wallets and keys
- Passkey smart wallets for employers and payees, no seed phrases. Library chosen on day 1 (passkey-kit or OpenZeppelin smart accounts). Fallback for the demo employer: Freighter.
- **Payline has its own keys, accounts and contracts.** Nothing is shared with CarePurse.

### Wording
- Every naira screen says: **"Live Stellar Testnet settlement · sandbox bank payout"**.
- A payslip status reads "Settled on Stellar", then "Paid to bank".
- Say "naira" and "USDC" in plain words. Give the gap as bps plus a plain sentence, for example "You received 0.8% fewer naira than the CBN rate".
- No long dashes in writing.

### Regulation (stated in the README)
- This is a testnet prototype. Mainnet needs licensed partners for naira payouts, and Payline holds no customer naira itself.
- Rules to plan for: SEC Nigeria digital-asset rules (ARIP), CBN rules on foreign-currency stablecoins and payments, KYC and AML for employers, payees and agent owners.
- Nigeria's Labour Act expects wages in legal tender. The default split for Nigerian employees is naira-first; whether a USDC share counts as wages needs legal advice.

## Prior art (check each claim before it goes in the README)

| Prior art | What it does | How Payline differs |
|---|---|---|
| Stellar Disbursement Platform (SDF) | Bulk payouts to recipient wallets | Naira bank legs, owner-only destinations, rate receipts |
| Toku, Deel, Rise, Bitwage | Crypto payroll services | Not open, no on-chain rate proof, employer controls destinations |
| Zebec on Stellar | Streaming payroll with cash-out | No owner-controlled splits or naira receipts |
| Open-source Soroban payroll contracts | Streaming or scheduled pay | No bank payout or rate proof |
| 10kobo (NEAR) | Agents and people pay Nigerian banks | Payroll, owner-only rule, Stellar-native, receipts vs CBN |
| TillFX (Celo) | Merchant till and naira cash-out | Shops, not payroll or agent payees |

## Open questions
- Is the judging split confirmed on the DoraHacks page? (The page blocks automated reads.)
- Can NGNC or cNGN be used on Stellar testnet today?
- Is ML-DSA verification live on Stellar testnet?
- Should the USDC share be capped for Nigerian employees?
