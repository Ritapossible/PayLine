# Payline

**Pay any Nigerian bank account in naira from USDC on Stellar: from a dashboard, an API, or an AI agent. Whoever owns a payee decides where the money goes, and every naira payout prints its rate against the CBN official rate.**

> Live Stellar Testnet settlement · sandbox bank payout
>
> Built for [Stellar Hacks: Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/), 14 to 29 December 2026. Work in progress: see [`PLAN.md`](PLAN.md).

## What it does

At month-end, Nigerian teams that hold dollars convert them by hand on P2P platforms to pay naira salaries. That risks frozen accounts, leaves no proof of the rate used, and gives staff no say in how they are paid.

With Payline, the employer signs **one** Stellar transaction that pays everyone or nobody:

- Each payee is paid in **naira to their bank, USDC to their wallet, or a split of both**.
- **Only the payee's owner can change where the money goes.** The employer cannot redirect anyone's pay, and an AI agent cannot redirect its own earnings.
- Every naira leg gets an on-chain **rate receipt**: the executed rate, the CBN reference rate, the gap in basis points, and our fee on its own line.
- **AI agents** can pay any Nigerian bank account in naira over x402 or through the MCP server, and an agent can be a payee whose pay follows its human owner's split.

Four ways in, one payout engine. The web app has a page for each audience and a `/demo` page that needs no sign-up; until the back end is hosted, the hosted site runs on sample data. Once it is, `/demo` also has a live step where a visitor sends a small testnet payout and watches each step settle on Stellar testnet (see "Live demo on /demo" in [`DEPLOY.md`](DEPLOY.md)).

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
pnpm smoke:payroll     # live payroll through the API: invite, bank account, accept, refused redirect, run, both legs (anchor and API running; not yet run on testnet)
pnpm seed:demo         # live: the demo team (Ada 70% naira, Tunde 100% naira, Ada's Support Agent) through the payroll API, safe to re-run (anchor and API running; not yet run on testnet)
pnpm demo:agent        # live: an agent wallet pays a bank account through x402 (402, sign, retry, settle) (anchor and API running)
pnpm mcp               # MCP server over HTTP at http://localhost:8789/mcp (API running)
pnpm -F @payline/web dev  # web app at http://localhost:3000: landing and audience pages, /demo (no sign-up, sample data, JSON at /api/demo for agents, /llms.txt), and the dashboard; wallet sign-in needs the API with API_CORS_ORIGINS=http://localhost:3000
cd contracts && cargo test
```

**Use Payline from Claude Desktop.** Add this to `claude_desktop_config.json` with the API running:

```json
{ "mcpServers": { "payline": { "command": "pnpm", "args": ["--silent", "--dir", "/path/to/payline", "mcp:stdio"], "env": { "PAYLINE_API_URL": "http://localhost:8788" } } } }
```

`pnpm setup:testnet` is safe to re-run. Secrets stay in `.env`; public keys go to `deploy/testnet.json`. To host the API, anchor and MCP server (one Docker image, testnet only), see [`DEPLOY.md`](DEPLOY.md). A single `pnpm demo` command arrives with the app.

## Contract and transactions

| Item | Value |
|---|---|
| `payline_registry` contract ID (testnet) | [`CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP`](https://stellar.expert/explorer/testnet/contract/CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP) |
| Example payroll run tx (live CBN rate on the receipt) | [`34bd8c3eafe7...`](https://stellar.expert/explorer/testnet/tx/34bd8c3eafe72752679d467a16e79cbfa32950d33fd54651096316a7e74a05f9) |
| Agent payout over x402: the agent's USDC transfer, settled by the x402.org facilitator | [`52a459bd74a5...`](https://stellar.expert/explorer/testnet/tx/52a459bd74a56da43f6e1492f40f1e84c28862688fb9e02d294b4d6c9e5e998f), [receipt `f41b66ad4e17...`](https://stellar.expert/explorer/testnet/tx/f41b66ad4e17f01a364d3049a3a20d53162e596428b0592a2a8207e70701b2a0), `API-TRANSFER-613BB-f41758c3-e9eb-48a6-91fb-c7f988d1abae` (saved under `agent` in [`deploy/testnet.json`](deploy/testnet.json)) |
| Example payout deposit to a muxed address | [`789809bc5885...`](https://stellar.expert/explorer/testnet/tx/789809bc588546903c43a85b52f8473fe0def664f23b9ef08d78ff21d106890a) |
| Its on-chain receipt (`record_payout`) | [`042a5e6b5f42...`](https://stellar.expert/explorer/testnet/tx/042a5e6b5f423e426797683e57f9f6878cd6b4651f70d868cc0cfb0280788b38) |
| Refund after the bank refused (receipt marked refunded) | [`e8821d1b22ca...`](https://stellar.expert/explorer/testnet/tx/e8821d1b22ca389f4297b6567f777b78cd5f5798299bfc167fa86d6cb8197b42) |
| Example sandbox bank transfer (Nomba id) | `API-TRANSFER-613BB-f3272fbe-fc17-41d4-8e57-2102fabf93e2`, saved in [`deploy/testnet.json`](deploy/testnet.json) under `bankRail` |
| Payout through the REST API with an API key: deposit, receipt, Nomba transfer | [`81e9c3cd5ace...`](https://stellar.expert/explorer/testnet/tx/81e9c3cd5ace446d002b9cba87767a52a40f67c2aa3b69f895a4d62d59e1387e), [receipt `28df3a8cc230...`](https://stellar.expert/explorer/testnet/tx/28df3a8cc2302783297c201ddd8cdacfaae194184399752c96ce883b1d0466dc), `API-TRANSFER-613BB-e185abf5-8ab1-4d33-adb3-738ccad5a46a` |
| Same API, bank refused, USDC returned | [`a890ead90d8c...`](https://stellar.expert/explorer/testnet/tx/a890ead90d8cfd1b5af46c545dbfc597ade26f2631be9b7a2b2a7b75ea7f2dd8) |
| Payees per payroll call (measured 14 Dec 2026) | 66 on testnet; we cap production calls at 50 ([details](deploy/bench-run-limit.json)) |

This contract was deployed on 15 December. The review fixes since then (a treasury balance check before any transfer, and bounds on rates and amounts) are in the code and its tests, and take effect on testnet once the contract is redeployed with a new ID. The payroll run above was made straight on the contract by `pnpm smoke:registry`; a payroll run through the API is still to come.

## What's finished and what's sandbox

| Part | Status |
|---|---|
| Stellar settlement and receipts | Live on Stellar testnet |
| Single payouts through the REST API with a key | Live on testnet: deposit, on-chain receipt, bank transfer, refund |
| Agent payouts over x402 | Live on testnet, settled by the x402.org facilitator |
| Naira quotes | Our sandbox anchor, built to the SEP-38 spec |
| Bank payouts and name check | Nomba sandbox: real API calls with Nomba transaction ids, no real money moves. Without Nomba account credentials a transfer's final status stays `pending` |
| CBN reference rate | Read live from the CBN's public rates API (`/api/GetAllExchangeRates`, US dollar central rate) |
| Payroll through the API, payslips, demo team | Built and tested against an in-memory copy of the contract's rules; not yet run on testnet (this build's sandbox cannot reach Soroban RPC) |
| Signed webhooks, MCP server, TypeScript SDK | Built and tested; the MCP server runs locally, the SDK is not published |
| Contract review fixes | In the code and tests; need a redeploy to take effect on testnet |
| Treasury funding over Circle CCTP V2 | Built and unit tested against Circle's testnet addresses (Base Sepolia, Ethereum Sepolia); no live burn and mint run yet. Mainnet is refused in code |
| Private ZK receipts | Built and in `main` (circuit, prover, on-chain verifier); not yet run on testnet. Needs the contract redeploy and `PROOF_SECRET` ([`PRIVATE_RECEIPTS.md`](PRIVATE_RECEIPTS.md)) |
| Hosting | Web app deployed on Vercel. The API, anchor and MCP server are not hosted yet; the Docker image and steps are ready ([`DEPLOY.md`](DEPLOY.md)) |
| Dashboard and payee app screens | Built: overview, single payout, payroll run, payees, payslips, the payee's own page, public receipts, and a developers page for API keys and webhooks |
| Public pages | Built: home, Personal, Business, Agents and Developers pages, and `/demo`, where people and agents can try PayLine with no sign-up |
| Passkey wallets | Built: people who sign in with email or Google can make a passkey smart wallet right after sign-up and approve with a fingerprint, no extension. Built on OpenZeppelin `stellar-accounts` (MIT), with a treasury-level daily spending limit checked on chain. Not yet run on testnet or tried in a real browser. An employer treasury on a passkey wallet and API-key signers are not wired up ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)) |
| Live step on `/demo` | Built: a demo wallet pays a sandbox bank account over x402 for the visitor and the screen follows it on-chain; turns on once the back end is hosted, not yet run against a hosted API |
| Data on the hosted site | Sample data only, until the API is hosted. Live data needs a sign-in: a Stellar wallet (Freighter), or email or Google through PayLine's Privy app once its app id is set. Approving money needs a Stellar wallet: Freighter, or a passkey wallet made on the site |

**What's left to make the rest live on testnet:** redeploy `payline_registry` so the review fixes and private receipts are on-chain, host the API and anchor, then run `pnpm smoke:payroll`, `pnpm seed:demo` and, if wanted, `pnpm smoke:funding` and the private-receipt proof run for fresh transaction hashes. Passkey wallets also need `pnpm deploy:treasury-kit` and the relayer settings in [`DEPLOY.md`](DEPLOY.md). These are setup steps, not missing code.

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

## Future work

- **Cross-chain funding:** Circle CCTP on Stellar brings an employer's USDC from another chain into the Stellar treasury, with no wrapped assets. Built on testnet from Base Sepolia and Ethereum Sepolia (`POST /v1/funding/cctp`, see `ARCHITECTURE.md`), not yet run live; Solana and mainnet come later.
- **Private receipts with ZK:** built and in `main`, not yet run on testnet: a payee proves a paid receipt's rate band, CBN date, gap bound and naira band without revealing who was paid or the bank account, verified on-chain with Stellar's BN254 and Poseidon host functions (`PRIVATE_RECEIPTS.md`). Public receipts stay as they are; payroll keeps its auditability.
- **Passkey treasury for employers and API-key signers:** the passkey wallet and its on-chain spending limit are built for email and Google users ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)). Next: an employer treasury that is a passkey wallet (needs a registry redeploy), and API keys as limited treasury signers ("balance mode" in `API.md`).

## License

MIT
