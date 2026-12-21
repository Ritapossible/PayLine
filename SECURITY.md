# Security policy

Payline is hackathon software that runs on **Stellar testnet only**, with a sandbox anchor and the Nomba bank sandbox. No real money moves. It has **not** had an external security audit. Do not deploy it to hold real value without your own independent review.

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

1. Open this repository on GitHub, go to the **Security** tab and choose **Report a vulnerability** (GitHub private vulnerability reporting).
2. Include what is affected (contract function, API route, service or package), the impact, and steps to reproduce or a proof of concept.

If that button is not available, open a public issue that says only "security contact needed", with no details, and we will reply with a private channel.

We will acknowledge a report as soon as we can and keep you updated while we fix it. Please give us reasonable time before any public disclosure.

## Scope

| In scope | Path |
|---|---|
| The registry contract: payees, owner-only destinations, `run_payroll`, receipts, private-receipt tree and Groth16 verifier | `contracts/payline_registry` |
| The Payout API: sign-in, sessions, API keys, payouts, payroll, x402, CCTP funding, webhooks, receipts | `services/api` |
| The sandbox anchor: SEP-10, SEP-38 quotes, deposit watcher, settler, refunds | `services/anchor` |
| The MCP server | `services/mcp` |
| The web app, including sign-in and the prepared-transaction signing flow | `apps/web` |
| Shared money math, Stellar helpers, CCTP message checks, bank rail adapter, SDK webhook verification | `packages/*` |
| The private-receipt circuit and prover | `circuits`, `packages/zk` |

Out of scope: `contracts/payroll_bench` (a benchmark contract, never used for payments), the sandbox nature of the anchor and bank rail themselves, and problems in upstream dependencies (Soroban SDK and host, Stellar SDK, Circle CCTP, x402.org facilitator, Privy, Nomba, snarkjs/circom). Please report those to their maintainers, though a heads-up about how they affect Payline is welcome.

## What we already know

These are accepted for the hackathon and written down so nobody reports them as new. Each one has a note in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md).

- **One key holds two roles on testnet.** The demo treasury account is also the contract admin (`scripts/deploy-registry.ts`). A real employer would use separate keys.
- **Service keys live in environment variables.** The treasury, anchor, settler, fee, CCTP relayer, passkey relayer and signing secrets are plain env values. Before mainnet they would move to a KMS or HSM.
- **The private-receipt trusted setup has one contribution.** Phase 2 of the Groth16 setup was run once by us (`PRIVATE_RECEIPTS.md`, "Trusted setup"). Whoever holds that contribution's randomness could forge proofs. A real launch needs a multi-party ceremony.
- **Rate limits are per minute and per caller.** Counts are kept in Postgres, so they hold across API copies (if Postgres stops answering, each copy counts in memory until it is back). Callers are told apart by IP (IPv6 by its /64) and, on signed-in routes, by organization too. A caller with many IPs still gets more. Money limits for agents and API keys are in the database and hold across copies.
- **Webhook secrets derive from one master key.** `API_WEBHOOK_SECRET` derives every endpoint's secret. A database leak alone cannot forge deliveries, but a leak of that key exposes them all. The rotation plan is in `ARCHITECTURE.md`, "Webhooks".
- **Passkey wallets are for people, not yet for employer treasuries.** Email and Google users can make a passkey wallet with an on-chain daily spending limit ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)). The owner passkey can change that limit, so it guards against API keys and mistakes, not against the owner. A lost passkey that was not synced can't be recovered. Employer treasuries still sign with a Stellar wallet such as Freighter, and API keys cannot move treasury funds: payouts made with a key are funded per payout by deposit.
- **The passkey relayer pays fees for every wallet.** It holds XLM only and is never a signer, but anyone signed in can make one wallet, and a passkey assertion proves only control of a P-256 key (a script can make one), so a flood of sign-ups could spend its XLM. Wallet creation, prepared transactions and sponsored calls are rate limited per person, and each person's sponsored fees are capped per rolling 24 hours (`PASSKEY_RELAYER_DAILY_XLM_PER_USER`). Many sign-ups still add up: watch the relayer's balance.
- **The contract has no upgrade path.** Fixes need a new deployment with a new contract id.

## Supported versions

Only the `main` branch is supported. There are no releases yet.
