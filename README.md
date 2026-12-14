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

Four ways in, one payout engine:

| Surface | For |
|---|---|
| Dashboard | Businesses and individuals: single payouts and payroll |
| REST API, webhooks, TypeScript SDK | Developers adding naira payouts to their own apps ([`API.md`](API.md)) |
| x402 endpoint | AI agents paying with their own USDC, no account needed |
| MCP server | AI assistants such as Claude and ChatGPT |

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

Requirements: Node 22+, pnpm 10, Rust with the `wasm32v1-none` target, and Stellar CLI 30+.

```bash
pnpm install
cp .env.example .env
pnpm setup:testnet     # creates and funds the treasury, anchor and settler accounts, buys testnet USDC
pnpm test              # TypeScript unit tests
cd contracts && cargo test
```

`pnpm setup:testnet` is safe to re-run. Secrets stay in `.env`; public keys go to `deploy/testnet.json`. The full `pnpm demo` command arrives with the app.

## Contract and transactions

| Item | Value |
|---|---|
| `payline_registry` contract ID (testnet) | to be added |
| Example payroll run tx | to be added |
| Example agent payout tx | to be added |
| Payees per payroll call (measured 14 Dec 2026) | 66 on testnet; we cap production calls at 50 ([details](deploy/bench-run-limit.json)) |

## What's finished and what's sandbox

| Part | Status |
|---|---|
| Stellar settlement and receipts | Live on Stellar testnet |
| Naira quotes | Our sandbox anchor, built to the SEP-38 spec |
| Bank payouts and name check | Paystack test mode: no real money moves |
| CBN reference rate | Read from the CBN's published rates |

**About the reference rate:** the contract records the CBN rate that Payline supplies, with its date and a hash of the page we read. Anyone can re-fetch the CBN page for that date and compare the hash.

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
6. Only a hash of each bank account is on-chain.
7. Agent caps and idempotency are checked in code, never in a prompt.
8. Failed bank payouts refund the payee's own wallet, never the employer.

## Regulation and the mainnet path

This is a testnet prototype. A mainnet version needs licensed partners for naira payouts (a SEP-38 anchor, or a naira stablecoin on Stellar) and KYC/AML for every user. It must also follow the SEC Nigeria and CBN rules on digital assets and stablecoins. Nigeria's Labour Act expects wages in legal tender, so the default split for Nigerian employees is naira-first.

## License

MIT
