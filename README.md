# Payline

**Pay any Nigerian bank account in naira from USDC on Stellar: from a dashboard, an API, or an AI agent. Whoever owns a payee decides where the money goes, and every naira payout prints its rate against the CBN official rate.**

> Live Stellar Testnet settlement · sandbox bank payout
>
> **Live site: [payline.r3ta.xyz](https://payline.r3ta.xyz)** · API (once hosted): `https://api.payline.r3ta.xyz/v1` · MCP (once hosted): `https://mcp.payline.r3ta.xyz/mcp`
>
> Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/), 14 to 29 December 2026. Work in progress: see [`PLAN.md`](PLAN.md).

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
| `payline_registry` contract ID (testnet, deployed 18 Dec) | [`CBLE4GXVGME2EKJHBLEFOWE2WRYNBG7VZ5KXM2RYVS5OCK6B6XFQ23BT`](https://stellar.expert/explorer/testnet/contract/CBLE4GXVGME2EKJHBLEFOWE2WRYNBG7VZ5KXM2RYVS5OCK6B6XFQ23BT) |
| Payroll run through the API: one `run_payroll` call pays the USDC leg and writes the receipt, then the anchor sends the naira leg | invite [`b43d637acbd1...`](https://stellar.expert/explorer/testnet/tx/b43d637acbd1630c11e9d51a58ac7d00cf4418d96c443fc0653b1f21be6d74fc), accept [`bb809879d938...`](https://stellar.expert/explorer/testnet/tx/bb809879d938ba6bc4f25d2d26e458bf4a19fc7e6f359b370f6977d9e2660bca), run [`df8fd09f55b8...`](https://stellar.expert/explorer/testnet/tx/df8fd09f55b826527b28e1ef88fc20b0965c84740752e8adbcfab3c0f029741d), `API-TRANSFER-613BB-2f019bb6-0422-4903-836a-a3c5ad333457` |
| Payroll run straight on the contract (live CBN rate on the receipt) | [`522f1f5c4e5e...`](https://stellar.expert/explorer/testnet/tx/522f1f5c4e5e9c2945cb0939987107bae7de9f341d145a4d1530a9c5e7163fae) |
| Agent payout over x402: the agent's USDC transfer, settled by the x402.org facilitator | [`43c56769fc8e...`](https://stellar.expert/explorer/testnet/tx/43c56769fc8e244de9d67783db6d7fb07ae585921204ef3441f20e1505c4947f), [receipt `60c5d059ee75...`](https://stellar.expert/explorer/testnet/tx/60c5d059ee7533abc80ea66b19265a87ca1facbebf8f5cd6c6317150b18b4705), `API-TRANSFER-613BB-ef67ae5c-f2de-4c7c-824f-a15621087f1a` (saved under `agent` in [`deploy/testnet.json`](deploy/testnet.json)) |
| Payout through the REST API with an API key: deposit to a muxed address, receipt, Nomba transfer | [`9384e85bd2f9...`](https://stellar.expert/explorer/testnet/tx/9384e85bd2f9a35e16e2325549bb15994a262053e67e9b2cc32c1d74afe0e361), [receipt `44a7e7df4393...`](https://stellar.expert/explorer/testnet/tx/44a7e7df4393c95d42f11be94bf75127c860b8f5d50c0f27644ff31b2a4938bb), `API-TRANSFER-613BB-9d7b2aea-2d92-43e7-93b1-f9ea49d1c169` |
| Same API, bank refused, USDC returned (receipt marked refunded) | [`7798c90f7836...`](https://stellar.expert/explorer/testnet/tx/7798c90f783611551db28eb76c0179868320927de6fdf10dd8443102a5e9a3ac) |
| Passkey-style treasury account (OpenZeppelin smart account): an API key signer pays within the daily limit, is refused over it, then the owner raises the limit | deploy [`6a520c6228a7...`](https://stellar.expert/explorer/testnet/tx/6a520c6228a72fdadfdf6e9af4db98a23710d79c4fa896b314048097505c5a2b), key pays [`ad2acc756aa9...`](https://stellar.expert/explorer/testnet/tx/ad2acc756aa998bbd81e2897ae645bafa089a10c6f0d84c9ceb60c2263a43a53), limit raised [`43f1c6ac5a29...`](https://stellar.expert/explorer/testnet/tx/43f1c6ac5a2966efdf1fa2247645432d19fe251b3c99256ad7fbac25ecedce97), pays again [`1fe826ede515...`](https://stellar.expert/explorer/testnet/tx/1fe826ede51599c650b90adcd5a085613357204eb0194d7160b209c91b7031da) (saved under `treasurySmoke`) |
| Private ZK receipt: the anchor commits a paid receipt to the contract's tree, the API proves its rate, CBN date, gap, fee and naira band without naming it, and `verify_receipt_proof` returns true (false with any bound changed) | receipt [`8d670c3cf11d...`](https://stellar.expert/explorer/testnet/tx/8d670c3cf11dd614b9520b3f86a07efa30ce4873fe529580ef5b8222109e5638), commit [`96d4d4ff431f...`](https://stellar.expert/explorer/testnet/tx/96d4d4ff431fbb0e1cc832cf9967d0bd27f4e8cd5c17285d005c900dc4ee4e4a); the proof and claim are saved under `privateReceipt` in [`deploy/testnet.json`](deploy/testnet.json). This payout reached paid with the anchor's sandbox-only assume-paid setting (bank reference `sandbox-assumed-...`) |
| Treasury funding over Circle CCTP V2: 1 USDC burned on Base Sepolia, attested by Circle, minted and forwarded to the Stellar treasury | burn [`0x40ee432687cf...`](https://sepolia.basescan.org/tx/0x40ee432687cf0b8b137565d93df75c4eaa3b0918d25cc3ba2ceb07a0e0be60a2), Stellar receive [`938f361bc55d...`](https://stellar.expert/explorer/testnet/tx/938f361bc55de60206518446da5a2fd6513d87807b100e7185c4f9299dcb1a4a) (saved under `cctpFunding`) |
| Example sandbox bank transfer (Nomba id) | `API-TRANSFER-613BB-f3272fbe-fc17-41d4-8e57-2102fabf93e2`, saved in [`deploy/testnet.json`](deploy/testnet.json) under `bankRail` |
| Payees per payroll call (measured 14 Dec 2026) | 66 on testnet; we cap production calls at 50 ([details](deploy/bench-run-limit.json)) |

All of the above ran on 18 December against the redeployed contract, which carries the review fixes (a treasury balance check before any transfer, and bounds on rates and amounts) and the private-receipt verifier. Nomba sandbox transfers stop at `PENDING_BILLING` without account credentials, so the naira legs show `paying_bank` with a Nomba transfer id.

## What's finished and what's sandbox

| Part | Status |
|---|---|
| Stellar settlement and receipts | Live on Stellar testnet |
| Single payouts through the REST API with a key | Live on testnet: deposit, on-chain receipt, bank transfer, refund |
| Agent payouts over x402 | Live on testnet, settled by the x402.org facilitator |
| Naira quotes | Our sandbox anchor, built to the SEP-38 spec |
| Bank payouts and name check | Nomba sandbox: real API calls with Nomba transaction ids, no real money moves. Without Nomba account credentials a transfer's final status stays `pending` |
| CBN reference rate | Read live from the CBN's public rates API (`/api/GetAllExchangeRates`, US dollar central rate) |
| Payroll through the API, payslips, demo team | Live on testnet: `pnpm smoke:payroll` invites a payee, refuses the employer's redirect, runs payroll and sends the naira leg to Nomba. `pnpm seed:demo` runs once the API is hosted |
| Signed webhooks, MCP server, TypeScript SDK | Built and tested; the MCP server runs locally, the SDK is not published |
| Contract review fixes | Live: the contract was redeployed with them on 18 Dec |
| Treasury funding over Circle CCTP V2 | Live on testnet (18 Dec, `pnpm smoke:funding`): 1 USDC from Base Sepolia to the Stellar treasury with Standard finality, about 22 minutes end to end. Ethereum Sepolia is built and unit tested. Mainnet is refused in code |
| Private ZK receipts | Live on testnet (18 Dec, `pnpm smoke:private-receipt`): a paid receipt committed on-chain, a Groth16 proof from the API, and `verify_receipt_proof` returning true, and false for a changed bound or another checker's context. Needs `PROOF_SECRET` on the anchor and API ([`PRIVATE_RECEIPTS.md`](PRIVATE_RECEIPTS.md)) |
| Hosting | Web app live at [payline.r3ta.xyz](https://payline.r3ta.xyz) on Vercel. The API, anchor and MCP server are not hosted yet; the Docker image and steps are ready ([`DEPLOY.md`](DEPLOY.md)), with `api.`, `anchor.` and `mcp.payline.r3ta.xyz` reserved for them |
| Dashboard and payee app screens | Built: overview, single payout, payroll run, payees, payslips, the payee's own page, public receipts, and a developers page for API keys and webhooks |
| Public pages | Built: home, Personal, Business, Agents and Developers pages, and `/demo`, where people and agents can try PayLine with no sign-up |
| Passkey wallets | Built: people who sign in with email or Google can make a passkey smart wallet right after sign-up and approve with a fingerprint, no extension. Built on OpenZeppelin `stellar-accounts` (MIT), with a treasury-level daily spending limit checked on chain. The treasury account and its limit ran live on testnet (`pnpm smoke:treasury-account`, 18 Dec); the passkey sign-up has not been tried in a real browser yet. An employer treasury on a passkey wallet and API-key signers are not wired up ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)) |
| Live step on `/demo` | Built: a demo wallet pays a sandbox bank account over x402 for the visitor and the screen follows it on-chain; turns on once the back end is hosted, not yet run against a hosted API |
| Data on the hosted site | Sample data only, until the API is hosted. Live data needs a sign-in: a Stellar wallet (Freighter), or email or Google through PayLine's Privy app once its app id is set. Approving money needs a Stellar wallet: Freighter, or a passkey wallet made on the site |

**What's left:** host the API, anchor and MCP server ([`DEPLOY.md`](DEPLOY.md)), set Payline's Privy app id, then run `pnpm seed:demo` against the hosted API. These are setup steps, not missing code.

**About the reference rate:** the contract records the CBN rate that Payline supplies and its date, and Payline keeps a SHA-256 of the exact CBN response it read. Anyone can query the CBN API for that date and compare.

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

Done during the hackathon and no longer future work: Circle CCTP V2 funding from Base Sepolia, private ZK receipts and the passkey treasury account with an on-chain spending limit all ran live on testnet on 18 December (see the table above).

### Next (January 2027)
- **Hosted back end and a public status page:** the API, anchor and MCP server on `*.payline.r3ta.xyz`, with `/health` checks shown on the site, so judges and integrators can see uptime.
- **Employer treasury on a passkey wallet:** today the employer signs payroll with a Stellar wallet. Next, the treasury itself is the OpenZeppelin smart account already deployed on testnet, so a finance lead approves a payroll run with a fingerprint and the daily spending limit is checked on chain (needs a registry redeploy, [`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)).
- **API keys as limited on-chain signers ("balance mode"):** an API key becomes a signer on the treasury account with its own spending cap, so a leaked key can only spend up to that cap, enforced by the contract rather than by our server.
- **Publish the SDKs:** `@payline/sdk` on npm, then a Python SDK generated from the same `openapi.yaml`.
- **Proof of income from payslips:** reuse the private-receipt circuit so a payee can prove "paid at least ₦X a month for N months" to a landlord or lender, without revealing the employer, the exact amount or the bank account.

### Later (towards mainnet)
- **A licensed off-ramp partner in place of the Nomba sandbox:** a SEP-24/31 anchor or a regulated partner that takes USDC and pays the bank itself, so Payline never holds naira, with KYC through SEP-12 and real bank confirmations on every receipt.
- **Scheduled payroll:** the employer approves a monthly budget once, and a spending policy on the treasury account lets each month's run go out on the set day, within that budget and to payees who already accepted.
- **Best-rate routing across anchors:** ask several SEP-38 anchors for a firm quote and take the best one, with every receipt still showing the gap to the CBN rate.
- **Statutory deductions:** PAYE tax and pension worked out in plain code and shown as separate receipt lines, never folded into the rate.
- **Agent policies on chain:** each agent gets its own smart account with a daily cap and an allowlist of bank accounts, so the limits hold even if the agent's key is stolen.
- **More corridors:** Ghana (cedi) and Kenya (shilling and M-Pesa) through local anchors, on the same contract and receipts.
- **More funding chains:** Solana Devnet and Ethereum Sepolia through CCTP, then mainnet, with a funding screen in the dashboard.
- **Accounting exports:** payroll and payout receipts straight into Xero and QuickBooks, in addition to today's CSV.
- **An independent audit** of the contracts and the money path before any mainnet launch.

## License

MIT
