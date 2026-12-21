# Payline

**Pay any Nigerian bank account in naira from USDC on Stellar: from a dashboard, an API, or an AI agent. Whoever owns a payee decides where the money goes, and every naira payout prints its rate against the CBN official rate.**

> Live Stellar Testnet settlement · sandbox bank payout
>
> **Live site: [payline.r3ta.xyz](https://payline.r3ta.xyz)** · API (once hosted): `https://api.payline.r3ta.xyz/v1` · MCP (once hosted): `https://mcp.payline.r3ta.xyz/mcp`
>
> Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/), 14 to 29 December 2026. Work in progress: see [`PLAN.md`](PLAN.md).

## For judges

**[payline.r3ta.xyz/judge](https://payline.r3ta.xyz/judge)** puts the proof on one page:

- **One click runs the live checks.** The contract verifies a private receipt proof on testnet and refuses three tampered copies. The hosted API refuses an agent asking ₦0.01 over its cap.
- **Five attacks, all refused.** Each is refused by the contract, the treasury's smart account, or plain code, never a prompt: redirecting someone else's pay, overspending a leaked API key, tampering with a private receipt, an agent going over its cap, and replaying an x402 payment.
- **Every proven transaction, linked.** Payroll, the x402 agent payout, API payouts and a refund, the passkey treasury, the private receipt and the CCTP funding, each with the command that runs it again. A test fails if the page drifts from `deploy/testnet.json`.

## What it does

At month-end, Nigerian teams that hold dollars convert them by hand on P2P platforms to pay naira salaries. That risks frozen accounts, leaves no proof of the rate used, and gives staff no say in how they are paid.

With Payline, the employer signs **one** Stellar transaction that pays everyone or nobody:

- Each payee is paid in **naira to their bank, USDC to their wallet, or a split of both**.
- **Only the payee's owner can change where the money goes.** The employer cannot redirect anyone's pay, and an AI agent cannot redirect its own earnings.
- Every naira leg gets an on-chain **rate receipt**: the executed rate, the CBN reference rate, the gap in basis points, and our fee on its own line.
- **AI agents** can pay any Nigerian bank account in naira over x402 or through the MCP server, and an agent can be a payee whose pay follows its human owner's split.

Four ways in, one payout engine. The web app at [payline.r3ta.xyz](https://payline.r3ta.xyz) has a page for each audience and a [`/demo`](https://payline.r3ta.xyz/demo) page that needs no sign-up; until the back end is hosted, the hosted site runs on sample data. Once it is, `/demo` also has a live step where a visitor sends a small testnet payout and watches each step settle on Stellar testnet (see "Live demo on /demo" in [`DEPLOY.md`](DEPLOY.md)).

| Surface | For | Status |
|---|---|---|
| Dashboard and payee app | Businesses and individuals: single payouts, payroll, payslips | Built; the hosted site shows sample data until the back end is hosted |
| REST API, webhooks, TypeScript SDK | Developers adding naira payouts to their own apps ([`API.md`](API.md), [`openapi.yaml`](openapi.yaml)) | Payouts live on testnet; SDK private until we publish it |
| x402 endpoint | AI agents paying with their own USDC, no account needed | Live on testnet |
| MCP server | AI assistants that speak MCP, such as Claude Desktop | Built and tested locally; not hosted yet |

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
pnpm api               # run the Payline API (sign-in, API keys, banks, quotes, payouts)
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

**Use Payline from Claude Desktop.** Add this to `claude_desktop_config.json` with the API running:

```json
{ "mcpServers": { "payline": { "command": "pnpm", "args": ["--silent", "--dir", "/path/to/payline", "mcp:stdio"], "env": { "PAYLINE_API_URL": "http://localhost:8788" } } } }
```

`pnpm setup:testnet` is safe to re-run. Secrets stay in `.env`; public keys go to `deploy/testnet.json`. To host the API, anchor and MCP server (one Docker image, testnet only), see [`DEPLOY.md`](DEPLOY.md).

## Contract and transactions

| Item | Value |
|---|---|
| `payline_registry` contract ID (testnet, deployed 21 Dec, with the rate guard and proof of reserves; older than the contract in this repo, so redeploy before hosting, see [`DEPLOY.md`](DEPLOY.md)) | [`CA6XG37G3RV6QJ64WYXHUSII752MTRTDM2OR4T3FEH5ABZTXULM6LLKL`](https://stellar.expert/explorer/testnet/contract/CA6XG37G3RV6QJ64WYXHUSII752MTRTDM2OR4T3FEH5ABZTXULM6LLKL) |
| Payroll run through the API: one `run_payroll` call pays the USDC leg and writes the receipt, then the anchor sends the naira leg | invite [`4da4fba90b6b...`](https://stellar.expert/explorer/testnet/tx/4da4fba90b6ba8ee5d860a5c42f8e31f1f1b8e413a3e527a571de9b50cf5f28d), accept [`f7d8dc3f34a5...`](https://stellar.expert/explorer/testnet/tx/f7d8dc3f34a511d0c242b7b3cab85b9540e40be250f9565787519b7cd29e7721), run [`9538cd3a7060...`](https://stellar.expert/explorer/testnet/tx/9538cd3a70600b1f7b4949a2835b15445eed772d7974eaa507e94084ab52c5c6), `API-TRANSFER-613BB-1a8a16cd-f4af-4dda-a33d-23dc0d008147` |
| Payroll run straight on the contract (live CBN rate on the receipt) | [`5a1b62e3de3f...`](https://stellar.expert/explorer/testnet/tx/5a1b62e3de3f5095575e6d1df61e84c5d2e570047ae219c40604f0b14bc7f66a) |
| Agent payout over x402: the agent's USDC transfer, settled by the x402.org facilitator | [`7bf772ff7050...`](https://stellar.expert/explorer/testnet/tx/7bf772ff705068a7de0242221d5d8804976499e473bdc286c5f1be744cce450f), [receipt `9d2300965c71...`](https://stellar.expert/explorer/testnet/tx/9d2300965c7176e536c46ad21f73a4fb07d5bfd153fd86330ac9b7eb1bc5afa8), `API-TRANSFER-613BB-f43a6d91-3205-421a-b9b2-8a89b076fbc4` (saved under `agent` in [`deploy/testnet.json`](deploy/testnet.json)) |
| Payout through the REST API with an API key: deposit to a muxed address, receipt, Nomba transfer | [`01aafa2b3aee...`](https://stellar.expert/explorer/testnet/tx/01aafa2b3aee3eea63b8a97df297c63f2cd8d8f66bead214831dcb214b869c74), [receipt `ab4560f2b56c...`](https://stellar.expert/explorer/testnet/tx/ab4560f2b56cf94298108e340c491e6bbdd64ce203b84df0fafd76596231caf5), `API-TRANSFER-613BB-5287d92a-c9d0-4243-bf0d-983aeb8e931d` |
| Same API, bank refused, USDC returned (receipt marked refunded) | [`c1b10427a6bc...`](https://stellar.expert/explorer/testnet/tx/c1b10427a6bcbf4245cfcb8915ba4e667e3f40f0286c136ceafdea93a9a55e06) |
| Passkey-style treasury account (OpenZeppelin smart account), run on 21 Dec with the treasury kit deployed then: an API key signer paid within the daily limit, was refused over it, then the owner raised the limit. The account in this repo is stricter and not deployed yet: an API key may sign only the registry's `run_payroll` (its payroll is capped by the same daily limit) and a bare transfer it signs is refused; `pnpm deploy:treasury-kit` then `pnpm smoke:treasury-account` checks that | deploy [`2c9b2fa0f5a6...`](https://stellar.expert/explorer/testnet/tx/2c9b2fa0f5a683c52da910de20d181df1a367745a564264c20523827659a67df), key pays [`f98161b3936a...`](https://stellar.expert/explorer/testnet/tx/f98161b3936add02553d06c03e8c7f89a214cadcb1852ee582167799812e6b62), limit raised [`90b5144417fe...`](https://stellar.expert/explorer/testnet/tx/90b5144417fe50df8f9b6686cb1ac7e84e82e322a0a569d78d8a777b443c51bb), pays again [`34e55fff7c35...`](https://stellar.expert/explorer/testnet/tx/34e55fff7c3594a8c04812233b62d44751ecac18597afe4f06a5cdcdc63d4506) (saved under `treasurySmoke`) |
| Rate guard and proof of reserves: the naira feed Payline publishes, read with Reflector's USDC feed on every naira receipt ([docs/ORACLE.md](docs/ORACLE.md)) | feed [`CA2YX6FL5WLLXL7J2YOAYEZGX6KFMAEBY3EQ3EGQO72QWIAFBQJY5OJ2`](https://stellar.expert/explorer/testnet/contract/CA2YX6FL5WLLXL7J2YOAYEZGX6KFMAEBY3EQ3EGQO72QWIAFBQJY5OJ2), registry deploy [`5c0fcd978943...`](https://stellar.expert/explorer/testnet/tx/5c0fcd978943ef76bbf43d4f529b9e4adc87cc12704e6f22dd31ef01f8f23898) |
| Private ZK receipt: the anchor commits a paid receipt to the contract's tree, the API proves its rate, CBN date, gap, fee and naira band without naming it, and `verify_receipt_proof` returns true (false with any bound changed) | receipt [`8d670c3cf11d...`](https://stellar.expert/explorer/testnet/tx/8d670c3cf11dd614b9520b3f86a07efa30ce4873fe529580ef5b8222109e5638), commit [`96d4d4ff431f...`](https://stellar.expert/explorer/testnet/tx/96d4d4ff431fbb0e1cc832cf9967d0bd27f4e8cd5c17285d005c900dc4ee4e4a); the proof and claim are saved under `privateReceipt` in [`deploy/testnet.json`](deploy/testnet.json). This payout reached paid with the anchor's sandbox-only assume-paid setting (bank reference `sandbox-assumed-...`) |
| Treasury funding over Circle CCTP V2: 1 USDC burned on Base Sepolia, attested by Circle, minted and forwarded to the Stellar treasury | burn [`0x40ee432687cf...`](https://sepolia.basescan.org/tx/0x40ee432687cf0b8b137565d93df75c4eaa3b0918d25cc3ba2ceb07a0e0be60a2), Stellar receive [`938f361bc55d...`](https://stellar.expert/explorer/testnet/tx/938f361bc55de60206518446da5a2fd6513d87807b100e7185c4f9299dcb1a4a) (saved under `cctpFunding`) |
| Example sandbox bank transfer (Nomba id) | `API-TRANSFER-613BB-f3272fbe-fc17-41d4-8e57-2102fabf93e2`, saved in [`deploy/testnet.json`](deploy/testnet.json) under `bankRail` |
| Payees per payroll call (measured 14 Dec 2026) | 66 on testnet; we cap production calls at 50 ([details](deploy/bench-run-limit.json)) |

The contract flows above ran again on 21 December against the contract deployed that morning, which adds the oracle rate guard and proof of reserves to the review fixes (a treasury balance check before any transfer, and bounds on rates and amounts) and the private-receipt verifier. The registry in this repo has changed since that deploy (see Contract review fixes below), so these flows have to run again after the redeploy. The CCTP funding run is from 18 December; it does not touch the contract. Nomba sandbox transfers stop at `PENDING_BILLING` without account credentials, so the naira legs show `paying_bank` with a Nomba transfer id.

## What's finished and what's sandbox

| Part | Status |
|---|---|
| Stellar settlement and receipts | Live on Stellar testnet |
| Single payouts through the REST API with a key | Live on testnet: deposit, on-chain receipt, bank transfer, refund |
| Agent payouts over x402 | Live on testnet, settled by the x402.org facilitator |
| Naira quotes | Our sandbox anchor, built to the SEP-38 spec |
| Other Stellar wallets | Built and tested: the anchor speaks SEP-1, 6, 10, 12, 24, 31 and 38, and passes Stellar's own anchor test suite for SEP-1, 10, 12, 31 and 38 and every withdrawal check of SEP-6 and 24 (deposits are not offered). Paid live on testnet through SEP-6 (with no amount), SEP-24 and SEP-31 on 21 Dec, each with a bank proof (`pnpm smoke:sep`, [docs/ANCHOR.md](docs/ANCHOR.md)). Not hosted yet |
| Bank payouts and name check | Nomba sandbox: real API calls with Nomba transaction ids, no real money moves. Without Nomba account credentials a transfer's final status stays `pending` |
| CBN reference rate | Read live from the CBN's public rates API (`/api/GetAllExchangeRates`, US dollar central rate) |
| Payroll through the API, payslips, demo team | Ran live on testnet on 18 Dec against the registry of that day; this version needs the redeployed registry first (see Contract review fixes). `pnpm smoke:payroll` invites a payee, refuses the employer's redirect, runs payroll and sends the naira leg to Nomba. `pnpm seed:demo` runs once the API is hosted |
| Signed webhooks, MCP server, TypeScript SDK | Built and tested; the MCP server runs locally, the SDK is not published |
| Contract review fixes | Partly live: the contract was redeployed with the first fixes on 18 Dec, and again on 21 Dec with the rate guard. The later 21 Dec changes (each payroll leg names the USDC wallet the employer previewed, one deposit may fund several payouts, an optional bank-proof gate, API keys limited to payroll on the treasury account) are built and tested but not deployed: they need `pnpm deploy:registry`, `pnpm deploy:bank-proof` and `pnpm deploy:treasury-kit` before they are live, and the API and the anchor refuse to start against the older registry ([`DEPLOY.md`](DEPLOY.md)) |
| Oracle rate guard | Live on testnet (21 Dec): the contract checks every naira receipt against a SEP-40 oracle rate (Reflector's USDC feed and Payline's naira feed from CoinGecko) and refuses a CBN or executed rate more than 5% off (7% for the executed rate once redeployed with this repo's defaults), or a stale price. The naira feed is published by Payline on testnet ([docs/ORACLE.md](docs/ORACLE.md)) |
| Proof of reserves | Live on testnet (21 Dec): the contract counts what the anchor owes on open naira legs and compares it with the USDC it holds; read it with `reserves()`, `GET /v1/reserves` or on `/judge`. Covers the USDC side; the naira side needs zkTLS |
| zkTLS bank proof | Live on testnet (21 Dec, `pnpm smoke:anchor`): the anchor sends the Nomba transfer through Reclaim's zkTLS attestor, and `payline_bank_proof` checks the attestor's signature over Nomba's answer and binds it to the receipt's amount and reference. Proves the sandbox bank accepted the transfer, not that it settled; the account stays off chain. Read it on `/judge` ([docs/BANK_PROOF.md](docs/BANK_PROOF.md)) |
| Treasury funding over Circle CCTP V2 | Live on testnet (18 Dec, `pnpm smoke:funding`): 1 USDC from Base Sepolia to the Stellar treasury with Standard finality, about 22 minutes end to end. Ethereum Sepolia is built and unit tested. Mainnet is refused in code |
| Private ZK receipts | Live on testnet (21 Dec, `pnpm smoke:private-receipt`): a paid receipt committed on-chain, a Groth16 proof from the API, and `verify_receipt_proof` returning true, and false for a changed bound or another checker's context. Needs `PROOF_SECRET` on the anchor and API ([`PRIVATE_RECEIPTS.md`](PRIVATE_RECEIPTS.md)) |
| Hosting | Web app live at [payline.r3ta.xyz](https://payline.r3ta.xyz) on Vercel. The API, anchor and MCP server are not hosted yet; the Docker image and steps are ready ([`DEPLOY.md`](DEPLOY.md)), with `api.`, `anchor.` and `mcp.payline.r3ta.xyz` reserved for them |
| Dashboard and payee app screens | Built: overview, single payout, payroll run, payees, payslips, the payee's own page, public receipts, and a developers page for API keys and webhooks |
| Public pages | Built: home, Personal, Business, Agents and Developers pages, and `/demo`, where people and agents can try PayLine with no sign-up |
| Passkey wallets | Built: people who sign in with email or Google can make a passkey smart wallet right after sign-up and approve with a fingerprint, no extension. Built on OpenZeppelin `stellar-accounts` (MIT), with a treasury-level daily spending limit checked on chain. The treasury account and its limit ran live on testnet (`pnpm smoke:treasury-account`, 21 Dec); the passkey sign-up has not been tried in a real browser yet. An employer treasury on a passkey wallet and API-key signers are not wired up ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)) |
| Live step on `/demo` | Built: a demo wallet pays a sandbox bank account over x402 for the visitor and the screen follows it on-chain; turns on once the back end is hosted, not yet run against a hosted API |
| Data on the hosted site | Sample data only, until the API is hosted. Live data needs a sign-in: a Stellar wallet (Freighter), or email or Google through PayLine's Privy app once its app id is set. Approving money needs a Stellar wallet: Freighter, or a passkey wallet made on the site |

**What's left:** host the API, anchor and MCP server ([`DEPLOY.md`](DEPLOY.md)), set Payline's Privy app id, then run `pnpm seed:demo` against the hosted API. These are setup steps, not missing code.

**About the reference rate:** the contract records the CBN rate that Payline supplies and its date, and Payline keeps a SHA-256 of the exact CBN response it read. Anyone can query the CBN API for that date and compare. Since 21 Dec the contract also refuses a CBN rate more than 5% from the on-chain oracle rate, so a wrong reference cannot reach a receipt ([docs/ORACLE.md](docs/ORACLE.md)).

## How it works

See [`ARCHITECTURE.md`](ARCHITECTURE.md). In short, one Soroban call (`run_payroll`) pays every leg and writes every receipt. Exact naira amounts come from firm SEP-38 quotes, agreed before the employer signs.

## Prior art and how Payline differs

Bulk payouts and crypto payroll already exist (Stellar Disbursement Platform, Toku, Deel, Rise, Bitwage, Zebec, open-source Soroban payroll contracts), and 10kobo lets agents pay Nigerian banks on NEAR. Payline's difference is the combination of:

- naira bank payouts;
- destinations only the payee's owner can change;
- public rate receipts against the CBN rate;
- people and agents on one rail.

## Security rules

1. Testnet only. No mainnet keys exist in this project.
2. No secrets in the repo; `.env.example` lists names only.
3. Only a payee's owner can change their destination (`require_auth` in the contract).
4. No admin function can redirect pay.
5. Receipts are append-only.
6. Only an HMAC of each bank account is on-chain (a plain hash of a 10-digit number could be brute-forced).
7. Agent caps and idempotency are checked in code, never in a prompt. No AI is in the money path: amounts, splits, quotes and caps are plain code.
8. A failed payroll bank leg refunds the payee's own wallet, never the employer. A failed single payout returns the USDC to the refund wallet the payer named.
9. One `run_payroll` call pays every leg and writes every receipt in one transaction, so each call (up to 50 payees) is all or nothing.

How to report a vulnerability, what is in scope and the risks we already accept are in [`SECURITY.md`](SECURITY.md). Assets, trust boundaries, threats and their mitigations are in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), and what has been tested, live and in CI, is in [`docs/TEST_EVIDENCE.md`](docs/TEST_EVIDENCE.md).

## Regulation and the mainnet path

This is a testnet prototype. Nomba's sandbox stands in for the bank leg (Paystack and Flutterwave only allow test transfers for registered businesses). A mainnet version replaces it with a licensed off-ramp partner that takes USDC and pays the bank itself (a SEP-38 anchor, a naira stablecoin on Stellar, or a partner such as Switch reached through CCTP), so Payline never holds naira. It also needs KYC/AML for every user. It must also follow the SEC Nigeria and CBN rules on digital assets and stablecoins. Nigeria's Labour Act expects wages in legal tender, so the default split for Nigerian employees is naira-first.

## Roadmap

The full roadmap, with what each step needs and when it counts as done, is in [`ROADMAP.md`](ROADMAP.md). In short:

- **Next (January 2027):**
  - the hosted back end with a public status page
  - the employer treasury on a passkey wallet
  - API keys as capped on-chain signers
  - published SDKs
  - proof of income from payslips
- **Then (Q1 2027), stronger proofs:**
  - zkTLS proof of final settlement and of the account (the accepted transfer is proved on testnet since 21 Dec)
  - an independent naira oracle in place of the feed Payline publishes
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
