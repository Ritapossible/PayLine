<div align="center">

<img src="docs/logo.svg" alt="PayLine logo" width="96" />

# PayLine

**Pay any Nigerian bank account in naira from USDC on Stellar: from a dashboard, an API, or an AI agent.**<br/>
Whoever owns a payee decides where the money goes, and every naira payout prints its rate against the CBN official rate.

[![CI](https://github.com/Ritapossible/PayLine/actions/workflows/ci.yml/badge.svg)](https://github.com/Ritapossible/PayLine/actions/workflows/ci.yml)
[![Stellar testnet](https://img.shields.io/badge/Stellar-testnet-0F0F0F?logo=stellar)](https://stellar.expert/explorer/testnet/contract/CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL)
[![Soroban](https://img.shields.io/badge/payroll-Soroban%20contract-0F0F0F)](contracts/payline_registry)
[![x402](https://img.shields.io/badge/agents-x402%20%2B%20MCP-0F0F0F)](https://www.x402.org)
[![SEP anchor](https://img.shields.io/badge/anchor-SEP--1%2F6%2F10%2F12%2F24%2F31%2F38-0F0F0F)](docs/ANCHOR.md)
[![Next.js](https://img.shields.io/badge/web-Next.js-0F0F0F?logo=nextdotjs)](apps/web)
[![License: MIT](https://img.shields.io/badge/license-MIT-0F0F0F)](LICENSE)

**[payline.r3ta.xyz](https://payline.r3ta.xyz)** · [Judge page](https://payline.r3ta.xyz/judge) · [Try it with no sign-up](https://payline.r3ta.xyz/demo)

</div>

> Live Stellar Testnet settlement · sandbox bank payout

| Service | URL |
|---|---|
| Hosted payroll contract (`payline_registry`) | [`CBDVMNAB…`](https://stellar.expert/explorer/testnet/contract/CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL) on Stellar testnet |
| Web app (Vercel) | [payline.r3ta.xyz](https://payline.r3ta.xyz) |
| REST API | `https://api.payline.r3ta.xyz/v1` ([`API.md`](API.md), [`openapi.yaml`](openapi.yaml)) |
| MCP server for AI assistants | `https://mcp.payline.r3ta.xyz/mcp` |
| Stellar anchor (SEP-1, 6, 10, 12, 24, 31, 38) | `https://anchor.payline.r3ta.xyz` ([stellar.toml](https://anchor.payline.r3ta.xyz/.well-known/stellar.toml)) |

The back end runs on a VPS (Docker Compose behind Caddy, [`DEPLOY.md`](DEPLOY.md)). Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/), 14 to 29 December 2026.

## Contents

[Try it](#try-it-in-two-minutes) · [For judges](#for-judges) · [How PayLine meets the judging criteria](#how-payline-meets-the-judging-criteria) · [What it does](#what-it-does) · [How to run](#how-to-run) · [Contract and transactions](#contract-and-transactions) · [What's finished and what's sandbox](#whats-finished-and-whats-sandbox) · [How it works](#how-it-works) · [Security rules](#security-rules) · [Known limits](#known-limits-of-this-testnet-build) · [Roadmap](#roadmap)

## Try it in two minutes

Recording a demo? Follow [DEMO_GUIDE.md](DEMO_GUIDE.md), a step-by-step phone script with what to show and say.

1. Open [payline.r3ta.xyz](https://payline.r3ta.xyz) and sign in with **email or Google**, or with a **Stellar wallet**: Varial (formerly Freighter) on a computer, or Albedo in any browser, phones included.
2. Right after an email or Google sign-in, make a **passkey wallet**: a Stellar smart wallet you approve with your fingerprint, face or screen lock. No extension, and PayLine pays its network fees.
3. Claim free testnet coins. The dashboard overview has a **Free testnet funds** card with both links:
   - **Test XLM** (for a Varial or Albedo account's network fees): [Stellar Lab friendbot](https://lab.stellar.org/account/fund?$=network$id=testnet).
   - **Test USDC** (the asset PayLine settles in): [Circle's faucet](https://faucet.circle.com), pick Stellar Testnet. A Varial or Albedo account first adds USDC issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`; a passkey wallet needs no setup.
4. Send a payout to a Nigerian bank account, invite payees and run payroll, or press **Run the demo payroll** on [/demo](https://payline.r3ta.xyz/demo#payroll) to watch a real run without funding anything.

Testnet coins have no value, and the bank leg is Nomba's sandbox: real API calls, no real naira.

## For judges

**Check it yourself in one command.** No keys, no accounts, no `.env`: a brand-new testnet wallet signs in to the live anchor, asks the live API for a payout and tries to cheat the live contracts (Node 22+, pnpm).

```bash
git clone https://github.com/Ritapossible/PayLine && cd PayLine && pnpm install && pnpm judge
```

```
PASS  SEP-1 stellar.toml lists the anchor's services  SEP-10, 24, 31, 38
PASS  friendbot funds a brand-new wallet
PASS  SEP-10 challenge signed, session token issued
PASS  SEP-38 live naira price for USDC  1 USDC = ₦1367.20
PASS  SEP-24 interactive cash-out opened with your token
PASS  the API refuses a request with no key  401 unauthorized
PASS  x402: an agent's payout request gets 402 Payment Required  pay 1.1026187 USDC for ₦1,500
PASS  attack refused: an agent asks ₦0.01 over its cap  422 over_payment_limit, refused in code before any quote
PASS  attack refused: a stranger redirects someone's pay to their own wallet  needs its owner, our signature refused
PASS  attack refused: a stranger marks a naira payout as paid at the bank  needs the settler, our signature refused
PASS  private receipt: the ZK proof verifies on chain  verify_receipt_proof = true
PASS  forged proof refused: the naira floor raised by one kobo  verify_receipt_proof = false
PASS  forged proof refused: a better rate claimed  verify_receipt_proof = false
PASS  forged proof refused: the proof replayed for another checker  verify_receipt_proof = false
PASS  zkTLS bank proof: Nomba's answer, signed by Reclaim's attestor, matches the receipt  ₦1500.00, checked on chain
PASS  proof of reserves: the anchor holds what it owes
PASS  MCP server: an AI assistant can connect and list its tools  6 tools
17/17 checks passed
```

The on-chain attacks are real calls to the live contracts, signed by your new wallet with auth enforced, simulated so nothing is sent. The code is [`apps/web/src/lib/judge/cli.ts`](apps/web/src/lib/judge/cli.ts).

**[payline.r3ta.xyz/judge](https://payline.r3ta.xyz/judge)** puts the proof on one page:

- **One click runs the live checks.** The contract verifies a private receipt proof on testnet and refuses three tampered copies. The hosted API refuses an agent asking ₦0.01 over its cap.
- **Five attacks, all refused.** Each is refused by the contract, the treasury's smart account, or plain code, never a prompt: redirecting someone else's pay, overspending a leaked API key, tampering with a private receipt, an agent going over its cap, and replaying an x402 payment.
- **Run a real payroll yourself.** [payline.r3ta.xyz/demo#payroll](https://payline.r3ta.xyz/demo#payroll) has a "Run the demo payroll" button: the hosted API pays the seeded demo team (Ada, Tunde and Ada's support agent) in one `run_payroll` call, signed by a small testnet treasury that can pay them but cannot invite anyone or change where pay goes. Runs are a few minutes apart for everyone together.
- **Every proven transaction, linked.** Payroll, the x402 agent payout, API payouts and a refund, the passkey treasury, the private receipt and the CCTP funding, each with the command that runs it again. A test fails if the page drifts from `deploy/testnet.json`.

## How PayLine meets the judging criteria

Full Orbit scores four questions out of 100. Here is where to check each one, and the entry requirements.

| Criterion | Where to check it |
|---|---|
| **Working product (30):** does it build, run and do what the README says? | Live at [payline.r3ta.xyz](https://payline.r3ta.xyz) with the API, anchor and MCP server hosted. Every step in the demo was done by hand on the live site, and each transaction is [linked](#live-on-payliner3taxyz-from-a-phone-26-dec). Judges can run a real payroll from [/demo](https://payline.r3ta.xyz/demo#payroll) and the live checks on [/judge](https://payline.r3ta.xyz/judge), or check it all from their own machine with [`pnpm judge`](#for-judges) (17 live checks, no keys) |
| **Innovation (25):** new for Stellar, or a real twist on a known idea? | One Soroban call pays every person and writes every receipt; each naira receipt carries its rate against the CBN official rate; AI agents pay banks over x402; a zkTLS proof of the bank's answer is checked on chain; private ZK receipts prove pay without naming it ([How it works](#how-it-works)) |
| **Market fit (25):** who is it for, and would they use it? | Nigerian teams paid in dollars, converting by hand each month ([What it does](#what-it-does), [Who it's for](#who-its-for)). Payees choose their own naira and USDC split, and the [mainnet path](#regulation-and-the-mainnet-path) names the licensed partner it needs |
| **Code quality (20):** would another developer trust it and build on it? | Tests run on every push ([CI](https://github.com/Ritapossible/PayLine/actions/workflows/ci.yml)): 83 contract tests, 263 API tests and 111 web tests, among others. Limits are enforced in code or on chain, never in a prompt ([Security rules](#security-rules)), and the API is typed from [`openapi.yaml`](openapi.yaml) |
| **Runs on Stellar:** contract IDs and transaction hashes | [Contract and transactions](#contract-and-transactions), with the full list in [`deploy/testnet.json`](deploy/testnet.json) |
| **Clear run instructions** | [How to run](#how-to-run) and [`AGENTS.md`](AGENTS.md), or the live link, or `pnpm install && pnpm judge` |
| **Upfront about what's unfinished** | [What's finished and what's sandbox](#whats-finished-and-whats-sandbox) and [Known limits](#known-limits-of-this-testnet-build): the bank leg is Nomba's sandbox, no real naira moves |

## Screenshots

All from the live site on Stellar testnet.

| Choose how you use PayLine | Add USDC from Base or Ethereum with Circle CCTP |
|---|---|
| ![Onboarding: for a business or for myself](docs/screenshots/onboarding.jpg) | ![CCTP funding: burn on Base Sepolia, minted on Stellar](docs/screenshots/cctp-funding.jpg) |

### The bank leg: real API calls, sandbox money

The naira goes to Nomba's sandbox. PayLine really calls Nomba's servers, but no real naira moves on testnet, and every screen says so ("Live Stellar Testnet settlement · sandbox bank payout").

**A naira payout's receipt.** The rate, the CBN official rate and the gap, PayLine's fee on its own line, and Nomba's own transfer id (`API-TRANSFER-…`), issued by Nomba, not by PayLine. The sandbox never reports a transfer paid, so the hosted demo marks it paid after two minutes and the receipt says so. The sandbox also makes up the account holder's name on each lookup.

![Payout receipt with rate, CBN gap, fee and Nomba transfer id](docs/screenshots/payout-receipt.jpg)

**The bank's answer, proved with zkTLS and checked on chain** ([`/judge`](https://payline.r3ta.xyz/judge)). The anchor sends the transfer through Reclaim's zkTLS attestor, which signs exactly what `sandbox.nomba.com` answered. The `payline_bank_proof` contract ([`CAX2GBGR…`](https://stellar.expert/explorer/testnet/contract/CAX2GBGRDXNQWYV4F5S745KMHKX6THADAIIQHOYMVUEJJIOHPMFTWJ2U)) checks that signature and binds it to the receipt's amount and reference ([proof transaction](https://stellar.expert/explorer/testnet/tx/0e4084c4b9e4c12f4abc4e4b2e3b74973cbb2160fa966c1354f220a5e54e92ba)). PayLine can't fake this answer. It proves Nomba accepted the transfer, not that it settled ([docs/BANK_PROOF.md](docs/BANK_PROOF.md)).

![zkTLS bank proof read live from the contract on /judge](docs/screenshots/bank-proof.jpg)

## What it does

At month-end, Nigerian teams that hold dollars convert them by hand on P2P platforms to pay naira salaries. That risks frozen accounts, leaves no proof of the rate used, and gives staff no say in how they are paid.

With PayLine, the employer signs **one** Stellar transaction that pays everyone or nobody:

- Each payee is paid in **naira to their bank, USDC to their wallet, or a split of both**.
- **Only the payee's owner can change where the money goes.** The employer cannot redirect anyone's pay, and an AI agent cannot redirect its own earnings.
- **When someone leaves, the employer removes them from payroll** in one tap on the Team page, signed with the employer's own account. An invite not yet accepted can be withdrawn the same way. Later runs pay them nothing, their past receipts and payslips stay, and the employer can invite them back; they are paid again only after they accept and choose their own destination.
- Every naira leg gets an on-chain **rate receipt**: the executed rate, the CBN reference rate, the gap in basis points, and our fee on its own line.
- **AI agents** can pay any Nigerian bank account in naira over x402 or through the MCP server, and an agent can be a payee whose pay follows its human owner's split.

Four ways in, one payout engine. The web app at [payline.r3ta.xyz](https://payline.r3ta.xyz) has a page for each audience and a [`/demo`](https://payline.r3ta.xyz/demo) page that needs no sign-up, with sample data and a live step where a visitor sends a small testnet payout and watches each step settle on Stellar testnet.

| Surface | For | Status |
|---|---|---|
| Dashboard and payee app | Businesses and individuals: single payouts, payroll, payslips | Live on testnet with the hosted API; sign in with a Stellar wallet, or email or Google |
| REST API, webhooks, TypeScript SDK | Developers adding naira payouts to their own apps ([`API.md`](API.md), [`openapi.yaml`](openapi.yaml)) | Payouts live on testnet; SDK private until we publish it |
| x402 endpoint | AI agents paying with their own USDC, no account needed | Live on testnet |
| MCP server | AI assistants that speak MCP, such as Claude Desktop | Hosted at `https://mcp.payline.r3ta.xyz/mcp` |

## Who it's for

| User | What they get |
|---|---|
| Employers (founders, finance leads) | One signature for the whole payroll, plus a receipt per payee for the books |
| Employees and contractors | Their own naira/USDC split, and nobody else can redirect their pay |
| Agent owners | Agent earnings land in their bank or wallet under their control |
| AI agents | One HTTP call reaches a Nigerian bank account |
| Developers | Self-serve API keys, signed webhooks, idempotent payouts |
| Accountants and auditors | Rates and fees they can check on-chain |

## How to run

Requirements: Node 22+, pnpm 10, Postgres 16 (for the anchor and the API), and for the contract Rust with the `wasm32v1-none` target and Stellar CLI 30+.

The quickest live check is an AI agent paying a Nigerian bank account over x402, on testnet with the Nomba sandbox:

```bash
pnpm install
cp .env.example .env   # then set DATABASE_URL
pnpm setup:testnet     # testnet accounts, funded, with testnet USDC; secrets stay in .env
pnpm anchor            # terminal 1
pnpm api               # terminal 2
pnpm demo:agent        # terminal 3: quote with the account name, 402, the agent pays, receipt
```

Everything else:

```bash
pnpm install
cp .env.example .env
pnpm setup:testnet     # creates and funds the treasury, anchor, settler, demo agent and live /demo accounts, buys testnet USDC
pnpm test              # TypeScript unit tests
pnpm smoke:bank        # live check against the Nomba sandbox: banks, name lookup, a transfer, a refused transfer
pnpm smoke:anchor      # live end to end on testnet: deposit, on-chain receipt, Nomba transfer, refunds (needs Postgres)
pnpm smoke:sep         # live over HTTP like a wallet: SEP-10, SEP-12, then SEP-6 (no amount), SEP-24 and SEP-31 paid with bank proofs (needs Postgres; uses 3 Reclaim proofs)
pnpm anchor            # run the sandbox anchor worker
pnpm api               # run the PayLine API (sign-in, API keys, banks, quotes, payouts)
pnpm smoke:api         # live: Stellar sign-in with the treasury, create, use and revoke an API key (API running)
pnpm smoke:payouts     # live through the API with a key: quote, payout, deposit, receipt, Nomba transfer, refund (anchor and API running)
pnpm smoke:private-receipt # live: a paid payout's receipt proved with ZK and checked by the contract (anchor with PROOF_SECRET and, on the public Nomba sandbox, SANDBOX_ASSUME_PAID_AFTER_SECONDS)
pnpm smoke:payroll     # live payroll through the API: invite, bank account, accept, refused redirect, run, both legs (anchor and API running; live on testnet 18 Dec)
pnpm seed:demo         # live: the demo team (Ada 70% naira, Tunde 100% naira, Ada's Support Agent) through the payroll API, safe to re-run (anchor and API running; run it against the hosted API)
pnpm demo:agent        # live: an agent wallet pays a bank account through x402 (402, sign, retry, settle) (anchor and API running)
pnpm mcp               # MCP server over HTTP at http://localhost:8789/mcp (API running)
pnpm -F @payline/web dev  # web app at http://localhost:3000: landing and audience pages, /demo (no sign-up, sample data, JSON at /api/demo for agents, /llms.txt), and the dashboard; wallet sign-in needs the API with API_CORS_ORIGINS=http://localhost:3000
cd contracts && cargo test
```

**Use PayLine from Claude Desktop.** Add this to `claude_desktop_config.json` with the API running:

```json
{ "mcpServers": { "payline": { "command": "pnpm", "args": ["--silent", "--dir", "/path/to/payline", "mcp:stdio"], "env": { "PAYLINE_API_URL": "http://localhost:8788" } } } }
```

`pnpm setup:testnet` is safe to re-run. Secrets stay in `.env`; public keys go to `deploy/testnet.json`. To host the API, anchor and MCP server (one Docker image, testnet only), see [`DEPLOY.md`](DEPLOY.md).

## Contract and transactions

What each `payline_registry` call does, and whose signature it needs. Nothing here lets an admin or the employer change where someone is paid.

```
invite_payee(employer, owner, kind, agent)      employer signs
accept_invite(payee_id, destination)            payee's owner signs: picks the split, bank and wallet
set_destination(payee_id, destination)          payee's owner signs
remove_payee(payee_id)                          employer signs: stops future pay, keeps every receipt
reinvite_payee(payee_id)                        employer signs: unpaid until the owner accepts again
run_payroll(employer, run_id, chunk, legs, ...) employer signs: pays every leg, writes every receipt
record_payout(record)                           anchor's settler signs: receipt for a single payout
mark_bank_paid / mark_refunded(source, ...)     anchor's settler signs: the bank's answer
commit_receipt(source, holder)                  payee's owner signs (settler for single payouts)
verify_receipt_proof(proof, claim)              anyone: checks a private receipt proof
payline_bank_proof.prove_transfer(source, ...)  anyone: the zkTLS attestor's signature is the authority
```

| Item | Value |
|---|---|
| `payline_registry` contract ID (testnet, redeployed 21 Dec with the audit fixes, the rate guard, proof of reserves and the bank-proof gate) | [`CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6`](https://stellar.expert/explorer/testnet/contract/CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6) |
| Payroll run through the API: one `run_payroll` call pays the USDC leg and writes the receipt, then the anchor sends the naira leg | invite [`a16bd3b22a97...`](https://stellar.expert/explorer/testnet/tx/a16bd3b22a9728e00b7aa72529b36a1f595fd39f6de0bf56356f4d31ab91038c), accept [`51b909f29e21...`](https://stellar.expert/explorer/testnet/tx/51b909f29e21c74ccc74b870e74966274de6c587090b7fd2c3ad1ac41363a7c7), run [`9870cd3b7114...`](https://stellar.expert/explorer/testnet/tx/9870cd3b7114fc9c1d8dd1bd72b2bd85f4719af47b6c46360c0b372c26d61c8d), `API-TRANSFER-613BB-0ce9692d-f0ae-44a3-9594-c9299fb2e67a` |
| Payroll run straight on the contract (live CBN rate on the receipt) | [`988ddda38ac1...`](https://stellar.expert/explorer/testnet/tx/988ddda38ac1de95b60730b42767442b638d1601ab3fd30dffc36941ec35c8c3) |
| Agent payout over x402: the agent's USDC transfer, settled by the x402.org facilitator | [`329809ac2fb7...`](https://stellar.expert/explorer/testnet/tx/329809ac2fb75eee77406248c8548efb83f852c593c0a570b9691f87dc137514), [receipt `0ab0c6d85ece...`](https://stellar.expert/explorer/testnet/tx/0ab0c6d85eceafe4b029f2a50b065c88477c5de2fb91bcab48ab502f39be2456), `API-TRANSFER-613BB-b0e70ce8-5e45-4d25-956a-c6a428aa83bc` (saved under `agent` in [`deploy/testnet.json`](deploy/testnet.json)) |
| Payout through the REST API with an API key: deposit to a muxed address, receipt, Nomba transfer | [`0d60425c7d55...`](https://stellar.expert/explorer/testnet/tx/0d60425c7d5528dad968b28cee35416d538423bd5ebf97ea2bbbeb986e400368), [receipt `2738431ecd54...`](https://stellar.expert/explorer/testnet/tx/2738431ecd54c996f0ef73f09373b934cd0634b40cf2ae0fab8ea38753d7dcb2), `API-TRANSFER-613BB-9e76a69d-40b7-48aa-acfd-251f33c4ec34` |
| Same API, bank refused, USDC returned (receipt marked refunded) | [`36d59c29e95d...`](https://stellar.expert/explorer/testnet/tx/36d59c29e95df546b3a7b964c98184dad67a282721161c3cfc494fc6ec53b1a1) |
| Passkey-style treasury account (OpenZeppelin smart account): an API key may sign only the registry's `run_payroll`, so a bare transfer it signs is refused by the account (`PayrollOnly`, #4105); the owner passkey pays within the daily limit, is refused over it, and raises the limit | deploy [`3de26b867ac2...`](https://stellar.expert/explorer/testnet/tx/3de26b867ac21b6aaa1eed3b2d604db80c356133a35aec04f4f4e21aa3ddc8e4), API key added [`b3cf2809dd01...`](https://stellar.expert/explorer/testnet/tx/b3cf2809dd01d3be827afbbb5309299dbee56352868a151a5a28084f6f98f7f6), owner pays [`07eaa6e58746...`](https://stellar.expert/explorer/testnet/tx/07eaa6e58746b499bd151bdac6717b3d830714baabb09d12fc3aae029234163e), limit raised [`0bff3b0bbb24...`](https://stellar.expert/explorer/testnet/tx/0bff3b0bbb2485e72baa0435669f552dfde8274fd7aede28a968c49025395a01), pays again [`57b4fb75d9b2...`](https://stellar.expert/explorer/testnet/tx/57b4fb75d9b2b1ea8e7066cd0a99c69eaf642b17036e31f0b9b79e5d80ff775f) (saved under `treasurySmoke`) |
| zkTLS bank proof: the anchor sends the Nomba transfer through Reclaim's attestor and `payline_bank_proof` checks the signed answer against the receipt | contract [`CAX2GBGRDXNQWYV4F5S745KMHKX6THADAIIQHOYMVUEJJIOHPMFTWJ2U`](https://stellar.expert/explorer/testnet/contract/CAX2GBGRDXNQWYV4F5S745KMHKX6THADAIIQHOYMVUEJJIOHPMFTWJ2U), receipt [`3feec414aee9...`](https://stellar.expert/explorer/testnet/tx/3feec414aee9bddb449968b6305baaf92035485e1885dcd50f7d770b0281cf0a), proof [`0e4084c4b9e4...`](https://stellar.expert/explorer/testnet/tx/0e4084c4b9e4c12f4abc4e4b2e3b74973cbb2160fa966c1354f220a5e54e92ba) (`pl-po-1014`) |
| Rate guard and proof of reserves: the naira feed PayLine publishes, read with Reflector's USDC feed on every naira receipt ([docs/ORACLE.md](docs/ORACLE.md)) | feed [`CA2YX6FL5WLLXL7J2YOAYEZGX6KFMAEBY3EQ3EGQO72QWIAFBQJY5OJ2`](https://stellar.expert/explorer/testnet/contract/CA2YX6FL5WLLXL7J2YOAYEZGX6KFMAEBY3EQ3EGQO72QWIAFBQJY5OJ2), registry deploy [`f558a72e6a77...`](https://stellar.expert/explorer/testnet/tx/f558a72e6a77e8fbbbebf7439f2cb98624ba4e86b9d48f9c3923acc5d0b959b8) |
| Private ZK receipt: the anchor commits a paid receipt to the contract's tree, the API proves its rate, CBN date, gap, fee and naira band without naming it, and `verify_receipt_proof` returns true (false with any bound changed) | receipt [`67c8ec02d975...`](https://stellar.expert/explorer/testnet/tx/67c8ec02d9751e10d8db84b5cd5fb6c702160624e51ba9e865bcaf3307ff8f78), commit [`fecd03b76767...`](https://stellar.expert/explorer/testnet/tx/fecd03b767675ea482da5cbd33a18ecf241ed07bb11f0b29daf5b78649b8dba3); the proof and claim are saved under `privateReceipt` in [`deploy/testnet.json`](deploy/testnet.json). This payout reached paid with the anchor's sandbox-only assume-paid setting (bank reference `sandbox-assumed-...`) |
| Treasury funding over Circle CCTP V2: 1 USDC burned on Base Sepolia, attested by Circle, minted and forwarded to the Stellar treasury | burn [`0x40ee432687cf...`](https://sepolia.basescan.org/tx/0x40ee432687cf0b8b137565d93df75c4eaa3b0918d25cc3ba2ceb07a0e0be60a2), Stellar receive [`938f361bc55d...`](https://stellar.expert/explorer/testnet/tx/938f361bc55de60206518446da5a2fd6513d87807b100e7185c4f9299dcb1a4a) (saved under `cctpFunding`) |
| Post-quantum treasury account (Protocol 30): the same OpenZeppelin smart account owned by an ML-DSA-65 key; every approval is checked by the host's `verify_sig_ml_dsa_65` through `payline_ml_dsa_verifier`. Another ML-DSA key signing as the owner is refused (#3003) and the 5 USDC limit still holds (`pnpm smoke:ml-dsa-account`) | verifier [`CDHNSAZ2…`](https://stellar.expert/explorer/testnet/contract/CDHNSAZ2LZ6CNBK3M4JB53BQG6HT75HXYWGJRIXZLIC44FVIM6W7GZJ7), account [`96127392d58e...`](https://stellar.expert/explorer/testnet/tx/96127392d58e0645a72644a4c617c0098faf8988ec259e585d64adc02104101c), owner pays [`5f19b7969969...`](https://stellar.expert/explorer/testnet/tx/5f19b79699692255f8c1a4c88e5484056c14367fe55996a07b3f95c5b46f1166), raises the limit [`415e2363833d...`](https://stellar.expert/explorer/testnet/tx/415e2363833d0e6817ead55340682501cf7c7823b3d448b62d77b0f80de2b30c), pays again [`65e7a16e4095...`](https://stellar.expert/explorer/testnet/tx/65e7a16e4095f7f90602307533cb7b1f9ecb4cbcbde9c69e275e3fc6c7d787ea) |
| Example sandbox bank transfer (Nomba id) | `API-TRANSFER-613BB-f3272fbe-fc17-41d4-8e57-2102fabf93e2`, saved in [`deploy/testnet.json`](deploy/testnet.json) under `bankRail` |
| Payees per payroll call (measured 14 Dec 2026) | 66 on testnet; we cap production calls at 50 ([details](deploy/bench-run-limit.json)) |

Every contract flow above ran again on the evening of 21 December against the registry redeployed with the audit fixes (each payroll leg names the USDC wallet the employer previewed, one deposit may fund several payouts, an optional bank-proof gate, API keys limited to payroll on the treasury account), on top of the rate guard, proof of reserves and the private-receipt verifier. The CCTP funding run is from 18 December; it does not touch the contract. Nomba sandbox transfers stop at `PENDING_BILLING` without account credentials, so the naira legs show `paying_bank` with a Nomba transfer id.

### Live on payline.r3ta.xyz, from a phone (26 Dec)

Everything below was done by hand in the live web app, with passkey wallets made on a phone and an Albedo wallet on a computer, on the hosted registry [`CBDVMNAB…`](https://stellar.expert/explorer/testnet/contract/CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL). No scripts and no admin keys. The demo video shows the same run.

| Step | On chain | Off chain |
|---|---|---|
| A business (R3TALABS) adds 10 USDC from Base Sepolia with Circle CCTP, into its passkey wallet `CDBFRD6T…` | Stellar mint [`34fe1c11a402...`](https://stellar.expert/explorer/testnet/tx/34fe1c11a402278532efee65f06edc28393bfe597af23f2f8a3e3dfe0f057249) (10.0000000 USDC) | Circle attestation, shown as four ticked steps in the app |
| Two invited people accept and choose their own split and bank, each signing from their own wallet (a phone passkey and an Albedo account). The employer can't change either | payee #8, 85% naira [`62e2b09087aa...`](https://stellar.expert/explorer/testnet/tx/62e2b09087aa12d5ab00a223aa2917c94c94f37658882062063b4cee240e5adf); payee #6, 90% naira [`f392af03b5c9...`](https://stellar.expert/explorer/testnet/tx/f392af03b5c93e38e64ee7e4f49e809ce2536bda28de4f410596234fb9feeb4d) (`destination_set` events) | Bank name check through Nomba's sandbox; only an HMAC of the account goes on chain |
| The business pays three payees with one passkey signature: run `7465800998089386976` | one transaction [`4b23a1c435f3...`](https://stellar.expert/explorer/testnet/tx/4b23a1c435f3fd63a4acce9af9a507021a5a15087f6177410367b549f566a8a5) (`run_settled`: 3 legs, 3.25 USDC to wallets, 16.75 USDC for naira legs, 0.10 USDC fee) | Naira legs sent to the Nomba sandbox, then shown Paid on each payslip |
| A food vendor pays ₦5,000 to an Access Bank account from an Albedo wallet: payout `PAY-20261226-QCAS` | deposit [`3b3fa6b4c09f...`](https://stellar.expert/explorer/testnet/tx/3b3fa6b4c09f7fe3296730f66987787fc8b2ad968d60581e55c4fd90befbdea4), receipt [`16d446db67bb...`](https://stellar.expert/explorer/testnet/tx/16d446db67bbbf8bbc37f17f386ee31ab199fa20c98772a4025fafc564400f5d) (payout 1004: ₦1,382.99 per $ against the CBN's ₦1,396.96, 100 bps, fee 0.0180768 USDC on its own line) | Nomba transfer `API-TRANSFER-613BB-897e3077-fa44-4d0e-8cbf-9a83ca699531`, marked paid by the sandbox rule; [public receipt](https://api.payline.r3ta.xyz/v1/public/receipts/po_01MAS13SNCWHJ1NQ5SKPC797N7) with `on_chain.state: verified` |
| The vendor makes a private receipt for that payout and the contract checks it | commit [`3d82d6ca52a8...`](https://stellar.expert/explorer/testnet/tx/3d82d6ca52a8fd2e39587796cbe77cc52acaf47d153225e971082a5082feebcc) (`receipt_committed`); `verify_receipt_proof` returns true, and false with the naira floor raised by one kobo | The proof is made by the API; it names no payee, bank or amount, only bands |
| An AI agent pays ₦1,500 to a bank over x402 from the [/judge](https://payline.r3ta.xyz/judge) page ("Send it on testnet"): payout `po_01MAS6W4XDAVZGS8GRXBQ5ARXG` | USDC paid over x402 [`888915af682c...`](https://stellar.expert/explorer/testnet/tx/888915af682cd84b93e054fb1a22fb1e8c64a38fdaef5bdf2fd81830c9d9364c), receipt [`7543ad8e9b68...`](https://stellar.expert/explorer/testnet/tx/7543ad8e9b680f8327ddb9e5e7316d3e274f414335ceda6547988e7899e2c28b) (payout 1005, 100 bps under the CBN rate) | Nomba transfer `API-TRANSFER-613BB-a9862230-a75b-4d27-b75d-24c4481671e4`; [public receipt](https://api.payline.r3ta.xyz/v1/public/receipts/po_01MAS6W4XDAVZGS8GRXBQ5ARXG), `on_chain.state: verified` |

Check any of these yourself: each hash opens on stellar.expert, and the public receipt answers without a key.

## What's finished and what's sandbox

| Part | Status |
|---|---|
| Stellar settlement and receipts | Live on Stellar testnet |
| Single payouts through the REST API with a key | Live on testnet: deposit, on-chain receipt, bank transfer, refund |
| Agent payouts over x402 | Live on testnet. Settled first by the x402.org facilitator; since 22 Dec by PayLine's own facilitator in the API, because x402.org refuses any payment above 50,000 stroops of fee and testnet rent now makes a signed transfer cost about 98,000 |
| Naira quotes | Our sandbox anchor, built to the SEP-38 spec |
| Other Stellar wallets | Built and tested: the anchor speaks SEP-1, 6, 10, 12, 24, 31 and 38, and passes Stellar's own anchor test suite for SEP-1, 10, 12, 31 and 38 and every withdrawal check of SEP-6 and 24 (deposits are not offered). Paid live on testnet through SEP-6 (with no amount), SEP-24 and SEP-31 on 21 Dec, each with a bank proof (`pnpm smoke:sep`, [docs/ANCHOR.md](docs/ANCHOR.md)). Not hosted yet |
| Bank payouts and name check | Nomba sandbox: real API calls with Nomba transaction ids, no real money moves. The sandbox's name check makes up a random name on every lookup and never asks the real bank, so the name shown won't match a real account's owner; the screens say so. Without Nomba account credentials a transfer's final status stays `pending` |
| CBN reference rate | Read live from the CBN's public rates API (`/api/GetAllExchangeRates`, US dollar central rate) |
| Removing a payee and inviting them back | Live on the hosted API and app since 26 Dec: **Remove from payroll** and **Invite back** on the Team page call the registry's employer-only `remove_payee` and `reinvite_payee` (no contract change or redeploy). Covered by the API tests: the payee and other businesses are refused, a removed payee can't be paid, and an invited-back payee must accept again. No live removal has been run on the demo team |
| Payroll through the API, payslips, demo team | Live on testnet (21 Dec, on the redeployed registry): `pnpm smoke:payroll` invites a payee, refuses the employer's redirect, runs payroll and sends the naira leg to Nomba |
| Hosted demo payroll | The hosted deployment has its own registry, whose admin is not its treasury. On the first one ([`CCNZ52VE…`](https://stellar.expert/explorer/testnet/contract/CCNZ52VEBRMEXLNKOUWJS7Q4O4K4Z6Y6V2L6BNMYPIWCJT5TJE2HHOZ3), 22 Dec) the demo team was seeded with admin-signed invites, and `POST /v1/demo/payroll` paid three payees in [one transaction](https://stellar.expert/explorer/testnet/tx/8e955024aa77f858420a9a599de2cd6cf9cd5a316fb4065fb187aa7eec147775), naira legs to the Nomba sandbox. It was redeployed with 7-day renewals as [`CCSVKSGE…`](https://stellar.expert/explorer/testnet/contract/CCSVKSGEU2JJBP5NLHEW2WGCIUMTO7CFLPG5FBXXSJPBHMQEJE4BVYHJ) ([deploy](https://stellar.expert/explorer/testnet/tx/22df693071d01fab83b385aaccc19d1fb280d26d28636bccf4757e73284498c0)) with a new naira feed [`CBHXPDW7…`](https://stellar.expert/explorer/testnet/contract/CBHXPDW7ZVNCLU5QOR5CE4UCQRHIDCKM5SCBQQK6KWXCAQ6QPJA5WGS7). After the redeploy the team was reseeded and the demo payroll ran again in [one transaction](https://stellar.expert/explorer/testnet/tx/83e43ecfe0062fc500e1986982039dfb84444d6ef99edb1a3b749836983b8691) (3 payees, ₦3,321.84 of naira legs). On 23 Dec the hosted registry was redeployed again as [`CBDVMNAB…`](https://stellar.expert/explorer/testnet/contract/CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL) ([deploy](https://stellar.expert/explorer/testnet/tx/97a1e9e46766a26e02546ade769f753910f6282afde7156d9a702547080a62bb)) so that every business runs its own payroll: the smoke paid a payee in [one run](https://stellar.expert/explorer/testnet/tx/2a7b0f0b988b561c94e58ff8aad5523bf055bce5bf2e51c5c5da295c02294f5e), and a second employer was refused when it tried to pay that payee, both from its own account (`NotEmployer`) and from the first one's. The demo team was reseeded on it with invites the demo business signed itself, and the demo payroll paid all three in [one transaction](https://stellar.expert/explorer/testnet/tx/8d69be3a9cfb1e107e0ca1495bf7b8801e7b8bacd6c6d4f7b1cb2ac65a7f15de). The "Run the demo payroll" button is on [/demo](https://payline.r3ta.xyz/demo#payroll) |
| Hosted x402, attacked live | An outside agent paid the hosted API over x402 ([tx `24feb94b…`](https://stellar.expert/explorer/testnet/tx/24feb94beb38cee225cb24c869f0e259b9a6296754743e30fd13e8086c864009), [receipt `2987b045…`](https://stellar.expert/explorer/testnet/tx/2987b04571c79ca810aa68142daee89e81abf48824ffdae981b5ac2ed22cf1da), payout reached `paid`). The same signed payment sent twice at once gave one payout and one settlement; replayed later it returned the same payout and settled nothing; reused for another payout it was refused; the same reference with another amount answered `409`. The agent's USDC fell by exactly one price (0.7261013) |
| Signed webhooks, MCP server, TypeScript SDK | Built and tested; the MCP server runs locally, the SDK is not published |
| Contract review fixes | Live on testnet: redeployed on 21 Dec with the audit fixes (each payroll leg names the USDC wallet the employer previewed, one deposit may fund several payouts, an optional bank-proof gate, API keys limited to payroll on the treasury account), and every contract smoke ran again on it |
| Oracle rate guard | Live on testnet (21 Dec): the contract checks every naira receipt against a SEP-40 oracle rate (Reflector's USDC feed and PayLine's naira feed, the average of CoinGecko and Coinbase published by its own service only when they agree) and refuses a CBN or executed rate more than 5% off (7% for the executed rate once redeployed with this repo's defaults), or a stale price. The naira feed is published by PayLine on testnet ([docs/ORACLE.md](docs/ORACLE.md)) |
| Proof of reserves | Live on testnet (21 Dec): the contract counts what the anchor owes on open naira legs and compares it with the USDC it holds; read it with `reserves()`, `GET /v1/reserves` or on `/judge`. Covers the USDC side; the naira side needs zkTLS |
| zkTLS bank proof | Live on testnet (21 Dec, `pnpm smoke:anchor`): the anchor sends the Nomba transfer through Reclaim's zkTLS attestor, and `payline_bank_proof` checks the attestor's signature over Nomba's answer and binds it to the receipt's amount and reference. Proves the sandbox bank accepted the transfer, not that it settled; the account stays off chain. Read it on `/judge` ([docs/BANK_PROOF.md](docs/BANK_PROOF.md)) |
| Treasury funding over Circle CCTP V2 | Live on testnet (18 Dec, `pnpm smoke:funding`): 1 USDC from Base Sepolia to the Stellar treasury with Standard finality, about 22 minutes end to end. Ethereum Sepolia is built and unit tested. Mainnet is refused in code |
| Private ZK receipts | Live on testnet (21 Dec, `pnpm smoke:private-receipt`): a paid receipt committed on-chain, a Groth16 proof from the API, and `verify_receipt_proof` returning true, and false for a changed bound or another checker's context. Needs `PROOF_SECRET` on the anchor and API ([`PRIVATE_RECEIPTS.md`](PRIVATE_RECEIPTS.md)). In the dashboard, each paid payout has a Private receipt card that makes the proof and has the contract check it |
| Post-quantum treasury account | Live on testnet (23 Dec, `pnpm smoke:ml-dsa-account`): ML-DSA-65 (FIPS 204) owner on the OpenZeppelin smart account, checked on chain by Protocol 30's host function. The account stores a SHA-256 commitment to the 1,952-byte public key (its limit is 256 bytes per key); each signature carries the key. Contract tests and the live run only: the site's employer treasury is not on it yet ([docs/TREASURY_ACCOUNT.md](docs/TREASURY_ACCOUNT.md#post-quantum-owner-ml-dsa)) |
| Private receipts on the hosted site | Live (26 Dec): every paid payout in the dashboard has a Private receipt card that makes the proof and has the contract check it. A payout made on the live site was committed ([`3d82d6ca52a8...`](https://stellar.expert/explorer/testnet/tx/3d82d6ca52a8fd2e39587796cbe77cc52acaf47d153225e971082a5082feebcc)) and its proof checked "verified", with a tampered copy refused ([DEPLOY.md](DEPLOY.md#private-receipts-on-the-hosted-site)) |
| Hosting | Live (22 Dec): web app on Vercel at [payline.r3ta.xyz](https://payline.r3ta.xyz); API, anchor and MCP server on a VPS with Docker Compose and Caddy at `api.`, `anchor.` and `mcp.payline.r3ta.xyz`, using the hosted deployment's own registry and keys ([`DEPLOY.md`](DEPLOY.md)) |
| Dashboard and payee app screens | Built: overview, single payout, payroll run, payees, payslips, the payee's own page, public receipts, and a developers page for API keys and webhooks |
| Public pages | Built: home, Personal, Business, Agents and Developers pages, and `/demo`, where people and agents can try PayLine with no sign-up |
| Passkey wallets | Built: people who sign in with email or Google can make a passkey smart wallet right after sign-up and approve with a fingerprint, no extension. Built on OpenZeppelin `stellar-accounts` (MIT), with a treasury-level daily spending limit checked on chain. The treasury account and its limit ran live on testnet (`pnpm smoke:treasury-account`, 21 Dec); on 22 Dec a passkey wallet was made from a phone browser on the live site ([`b15d4337c5df...`](https://stellar.expert/explorer/testnet/tx/b15d4337c5dfaca9dd24af06f0f6f1e016c977b9048e7e6709172a06e4045506)). An employer treasury on a passkey wallet and API-key signers are not wired up ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)) |
| Live step on `/demo` | Live with the hosted API: a demo wallet pays a sandbox bank account over x402 for the visitor and the screen follows it on-chain |
| Data on the hosted site | Live testnet data after sign-in: a Stellar wallet (Varial or Albedo), or email or Google through PayLine's Privy app. Approving money needs a Stellar wallet: Varial, Albedo, or a passkey wallet made on the site. On the hosted demo, Nomba's public sandbox cannot report a transfer paid, so the anchor marks an accepted transfer paid after two minutes and the receipt says "Sandbox: marked paid by PayLine, not confirmed by a bank". "Explore with sample data" needs no sign-in |

**What's left:** the hosted contracts were redeployed with the 7-day storage renewal on 23 Dec and the demo payroll ran again on them. Still to do: the employer treasury on a passkey wallet with API keys as capped signers (balance mode), and the known limits below, before any mainnet launch.

**About the reference rate:** the contract records the CBN rate that PayLine supplies and its date, and PayLine keeps a SHA-256 of the exact CBN response it read. Anyone can query the CBN API for that date and compare. Since 21 Dec the contract also refuses a CBN rate more than 5% from the on-chain oracle rate, so a wrong reference cannot reach a receipt ([docs/ORACLE.md](docs/ORACLE.md)).

## How it works

### Architecture

```mermaid
flowchart LR
    subgraph People["People and agents"]
        E["Employer<br/>(dashboard)"]
        Y["Payee<br/>(My pay)"]
        AG["AI agent<br/>(x402 or MCP)"]
        DV["Developer<br/>(REST API key)"]
    end

    subgraph Vercel["Web app · Vercel"]
        W["Next.js<br/>dashboard, /demo, /judge"]
    end

    PV["Privy<br/>email / Google sign-in"]

    subgraph VPS["Back end · VPS (Docker)"]
        API["PayLine API<br/>payroll, payouts, x402,<br/>passkey relayer"]
        MCP["MCP server<br/>no keys"]
        AN["Sandbox anchor<br/>SEP-38 quotes, SEP-6/24/31,<br/>settler"]
        DB[("Postgres")]
    end

    subgraph Stellar["Stellar testnet"]
        R["payline_registry<br/>(Soroban): payees,<br/>run_payroll, receipts"]
        PW["Passkey wallet<br/>(smart account,<br/>daily limit)"]
        OR["Oracles<br/>Reflector USDC +<br/>naira feed"]
        BP["payline_bank_proof<br/>zkTLS checker"]
        U["USDC (Circle)"]
        F["x402 facilitator"]
    end

    CBN["CBN rates API"]
    NB["Nomba sandbox<br/>Nigerian bank transfer"]
    RC["Reclaim attestor<br/>(zkTLS)"]

    E --> W
    Y --> W
    W -- "sign-in" --> PV
    W --> API
    DV --> API
    AG --> MCP --> API
    AG -- "402, sign, retry" --> API
    API -- "facilitator settles" --> F --> U
    API --> DB
    AN --> DB
    API -- "firm naira quote" --> AN
    AN -- "reference rate" --> CBN
    E -- "signs run_payroll" --> R
    PW -- "passkey approves" --> R
    R -- "rate check" --> OR
    R -- "USDC legs" --> U
    AN -- "watches receipts" --> R
    AN -- "pays naira" --> RC --> NB
    AN -- "bank proof" --> BP
```

- **The contract holds the rules.** Only a payee's owner can set where their pay goes, one `run_payroll` call pays every leg and writes every receipt, and each naira receipt is checked against an on-chain oracle rate.
- **The anchor is the off-ramp.** It quotes naira (SEP-38), watches the contract's receipts, sends the naira through Nomba's sandbox via Reclaim's zkTLS attestor, and records a proof the bank accepted the transfer.
- **No AI in the money path.** Amounts, splits, quotes and caps are plain code; agent caps are checked in code, never in a prompt.
- More detail in [`ARCHITECTURE.md`](ARCHITECTURE.md).

### A payroll run

```mermaid
sequenceDiagram
    autonumber
    actor Emp as Employer
    participant Web as Dashboard
    participant API as PayLine API
    participant An as Anchor
    participant C as payline_registry
    participant N as Nomba sandbox
    actor Pay as Payee

    Pay->>C: accept invite, choose split and bank (own signature)
    Emp->>Web: Run payroll
    Web->>API: prepare run
    API->>An: firm SEP-38 naira quote per leg
    An-->>API: quotes (rate, CBN rate, fee on its own line)
    API-->>Web: one unsigned run_payroll transaction
    Emp->>C: signs once (wallet or passkey)
    Note over C: checks every destination is the one the payee chose,<br/>checks rates against the oracle,<br/>pays USDC legs, writes every receipt, all or nothing
    C-->>An: naira receipts
    An->>N: bank transfer (through the zkTLS attestor)
    N-->>An: accepted, transfer id
    An->>C: mark paid (with bank proof), or refund the payee's wallet
    Pay->>Web: payslip with rate, CBN gap and fee
```

### An AI agent paying a bank (x402)

```mermaid
sequenceDiagram
    autonumber
    actor A as AI agent
    participant API as PayLine API
    participant F as x402 facilitator
    participant C as payline_registry
    participant An as Anchor
    participant N as Nomba sandbox

    A->>API: POST payout (bank, account, naira amount)
    API->>API: name check, caps checked in code
    API-->>A: 402 Payment Required (exact USDC, quote id)
    A->>A: signs a USDC transfer with its own wallet
    A->>API: retry with X-PAYMENT
    API->>F: verify and settle
    F-->>API: settled on Stellar testnet
    API->>An: deposit for the quote
    An->>C: on-chain receipt (rate, CBN rate, fee)
    An->>N: naira transfer
    API-->>A: receipt and transfer id
```

## Prior art and how PayLine differs

Bulk payouts and crypto payroll already exist (Stellar Disbursement Platform, Toku, Deel, Rise, Bitwage, Zebec, open-source Soroban payroll contracts), and 10kobo lets agents pay Nigerian banks on NEAR. PayLine's difference is the combination of:

- naira bank payouts;
- destinations only the payee's owner can change;
- public rate receipts against the CBN rate;
- people and agents on one rail.

## Security rules

1. Testnet only. No mainnet keys exist in this project.
2. No secrets in the repo; `.env.example` lists names only.
3. Only a payee's owner can change their destination (`require_auth` in the contract).
4. No admin function can redirect pay. Removing a payee (`remove_payee`) needs the employer's own signature and only stops future pay; inviting them back (`reinvite_payee`) leaves them unpaid until they accept again and pick the destination themselves. The employer can't set one for them.
5. Receipts are append-only.
6. Only an HMAC of each bank account is on-chain (a plain hash of a 10-digit number could be brute-forced).
7. Agent caps and idempotency are checked in code, never in a prompt. No AI is in the money path: amounts, splits, quotes and caps are plain code.
8. A failed payroll bank leg refunds the payee's own wallet, never the employer. A failed single payout returns the USDC to the refund wallet the payer named.
9. One `run_payroll` call pays every leg and writes every receipt in one transaction, so each call (up to 50 payees) is all or nothing.

### Known limits of this testnet build

These came out of the 21 Dec pre-hosting audit. They are acceptable for a testnet demo and must be closed before mainnet.

1. **The development registry is single-employer.** Since 23 Dec any business runs payroll for its own team on the hosted registry ([`CBDVMNAB…`](https://stellar.expert/explorer/testnet/contract/CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL)), each from its own account. The development registry behind the /judge evidence (`CBQEWOQE…`) is the older single-employer contract and was left as it is so its proofs stay valid; this build refuses to start against it, so local development needs `pnpm deploy:registry` first.
2. **A bank proof doesn't name the beneficiary.** The zkTLS proof shows Nomba accepted a transfer of the receipt's amount with the receipt's reference, not which account received the naira ([docs/BANK_PROOF.md](docs/BANK_PROOF.md)).
3. **The settler is trusted.** It writes single-payout receipts and marks receipts paid or refunded; the contract can't see the bank, so nothing on chain checks those payouts. Partly closed: each receipt stores the deposit transaction it names, and the admin can require a bank proof before a receipt is marked paid (refunds never need one).
4. **PayLine publishes its own naira rate.** The oracle guard compares quotes with a naira feed PayLine publishes. Since 22 Dec a separate service with its own key publishes it, apart from the anchor, and only the average of CoinGecko and Coinbase when they agree within 1.5%. So neither a break-in on the anchor alone nor one bad source can move it, but the key is still ours ([docs/ORACLE.md](docs/ORACLE.md)). An independent naira feed is needed before mainnet.
5. **The ZK receipt keys come from a one-contribution setup.** Whoever saw that entropy could forge proofs; the setup script now runs a multi-party ceremony, but the testnet keys are unchanged, so a launch needs that ceremony and a redeploy ([PRIVATE_RECEIPTS.md](PRIVATE_RECEIPTS.md)).
6. **Personal data isn't encrypted per column.** Names and bank account numbers in the API's and anchor's databases rely on the database and disk being protected; they are kept out of logs and purged when unused (`ANCHOR_RETENTION_DAYS`), but not encrypted field by field, and each service uses one database role.
7. **Testnet storage rent is very high (since 22 Dec).** A new 3.2 KB entry costs about 60 XLM, and a run's rent can exceed the most a plain transaction can carry (about 429 XLM). What changed: the contracts renew entries and their own instance for 7 days, not the network maximum (a lapsed entry is archived and can be restored, never lost); the hosted registry was redeployed that way ([`CCSVKSGE…`](https://stellar.expert/explorer/testnet/contract/CCSVKSGEU2JJBP5NLHEW2WGCIUMTO7CFLPG5FBXXSJPBHMQEJE4BVYHJ), where an invite simulates at about 9 XLM against 225 XLM on the old one; the current hosted registry, [`CBDVMNAB…`](https://stellar.expert/explorer/testnet/contract/CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL), keeps the same 7-day renewals); and the API, the anchor, the demo payroll and Varial now send any transaction above the cap as a fee bump paid by its own signer. A passkey wallet's calls are still capped by the relayer's limits (`PASSKEY_RELAYER_MAX_FEE_XLM`, `PASSKEY_RELAYER_DAILY_XLM_TOTAL`), and a receipt the anchor can't write is refunded rather than left waiting. Fees are testnet XLM, which friendbot gives away; the hourly monitor (`.github/workflows/monitor.yml`) warns before a hot account runs low. Since 23 Dec the anchor also renews the registry's storage once an hour (instance, code, payees, destinations, reserves, the live tree nodes, and the oracle and bank-proof contracts it calls) whenever under 3 days are left, and restores anything archived; `scripts/monitor.ts` warns below 2 days.

Not built: **balance mode** (an API key as a capped on-chain signer on the employer's treasury, [`API.md`](API.md), "Funding modes"). The smart account it needs is built and live on testnet; the API side is not, so API-key payouts are funded per payout by deposit. Also not built: a developer docs page.

The full trust model, key by key, and the smaller items to fix before mainnet are in [`SECURITY.md`](SECURITY.md).

How to report a vulnerability, what is in scope and the risks we already accept are in [`SECURITY.md`](SECURITY.md). Assets, trust boundaries, threats and their mitigations are in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), and what has been tested, live and in CI, is in [`docs/TEST_EVIDENCE.md`](docs/TEST_EVIDENCE.md).

## Regulation and the mainnet path

This is a testnet prototype. Nomba's sandbox stands in for the bank leg (Paystack and Flutterwave only allow test transfers for registered businesses). A mainnet version replaces it with a licensed off-ramp partner that takes USDC and pays the bank itself (a SEP-38 anchor, a naira stablecoin on Stellar, or a partner such as Switch reached through CCTP), so PayLine never holds naira. One candidate is [Linq for Business](https://switch.uselinq.xyz/llms-full.txt): it takes USDC on Stellar and pays Nigerian banks, with a bank-name check and signed webhooks. Access is invite-only and it runs on mainnet only, with no sandbox, so it is not integrated: this build stays on testnet. It also needs KYC/AML for every user. It must also follow the SEC Nigeria and CBN rules on digital assets and stablecoins. Nigeria's Labour Act expects wages in legal tender, so the default split for Nigerian employees is naira-first.

## Roadmap

The full roadmap, with what each step needs and when it counts as done, is in [`ROADMAP.md`](ROADMAP.md). In short:

- **Next (January 2027):**
  - a public status page for the hosted back end
  - the employer treasury on a passkey wallet
  - API keys as capped on-chain signers
  - published SDKs
  - proof of income from payslips
- **Then (Q1 2027), stronger proofs:**
  - zkTLS proof of final settlement and of the account (the accepted transfer is proved on testnet since 21 Dec)
  - an independent naira oracle in place of the feed PayLine publishes
- **Built on testnet (21 Dec):** every naira receipt is checked on chain against a SEP-40 oracle rate and refused if it is more than 5% off, and the contract's own count of what the anchor owes is readable by anyone as proof of reserves ([docs/ORACLE.md](docs/ORACLE.md)); and the bank's answer to each naira transfer is proved with zkTLS and checked by a contract ([docs/BANK_PROOF.md](docs/BANK_PROOF.md))
- **Later (towards mainnet):**
  - a licensed off-ramp partner over SEP-31 in place of the Nomba sandbox
  - the SEP-1/6/10/12/24/31/38 anchor (built on testnet, [docs/ANCHOR.md](docs/ANCHOR.md)) moved onto that partner
  - scheduled payroll
  - best-rate routing across anchors
  - PAYE and pension lines
  - agent policies on chain
  - Ghana and Kenya
  - more CCTP chains
  - accounting exports
  - an independent audit

## License

MIT
