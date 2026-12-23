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
| The post-quantum (ML-DSA-65) verifier for the treasury account | `contracts/payline_ml_dsa_verifier` |

Out of scope: `contracts/payroll_bench` (a benchmark contract, never used for payments), the sandbox nature of the anchor and bank rail themselves, and problems in upstream dependencies (Soroban SDK and host, Stellar SDK, Circle CCTP, x402.org facilitator, Privy, Nomba, snarkjs/circom). Please report those to their maintainers, though a heads-up about how they affect Payline is welcome.

## What we already know

These are accepted for the hackathon and written down so nobody reports them as new. Each one has a note in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md).

- **On the development registry one key holds two roles.** Its demo treasury is also the admin (`scripts/deploy-registry.ts`). The hosted registry keeps the admin on a separate key that stays off every server.
- **Service keys live in environment variables.** The treasury, anchor, settler, fee, CCTP relayer, passkey relayer, x402 facilitator, test USDC faucet and signing secrets are plain env values. Before mainnet they would move to a KMS or HSM.
- **The private-receipt trusted setup has one contribution.** Phase 2 of the Groth16 setup for the committed testnet key was run once by us, with its entropy on the command line (`PRIVATE_RECEIPTS.md`, "Trusted setup"). Whoever saw that entropy could forge proofs. The setup script now supports a multi-party ceremony with a beacon; a real launch must use it and redeploy.
- **Rate limits are per minute and per caller.** Counts are kept in Postgres, so they hold across API copies (if Postgres stops answering, each copy counts in memory until it is back). Callers are told apart by IP (IPv6 by its /64) and, on signed-in routes, by organization too. A caller with many IPs still gets more. Money limits for agents and API keys are in the database and hold across copies.
- **Webhook secrets derive from one master key.** `API_WEBHOOK_SECRET` derives every endpoint's secret. A database leak alone cannot forge deliveries, but a leak of that key exposes them all. The rotation plan is in `ARCHITECTURE.md`, "Webhooks".
- **Passkey wallets are for people, not yet for employer treasuries.** Email and Google users can make a passkey wallet with an on-chain daily spending limit ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)). The owner passkey can change that limit, so it guards against API keys and mistakes, not against the owner. A lost passkey that was not synced can't be recovered. Employer treasuries still sign with a Stellar wallet such as Freighter, and API keys cannot move treasury funds: payouts made with a key are funded per payout by deposit.
- **The API runs its own x402 facilitator.** The public facilitator at x402.org refuses Stellar payments above 50,000 stroops of fee, and testnet rent now makes a signed transfer cost about 98,000, so the hosted API settles agents' payments itself with `X402_FACILITATOR_SECRET`. That account holds XLM only and is used for nothing else (the API refuses to start if it matches another key). It submits the agent's own signed transfer and pays its fee; it can't change the amount, the asset or the recipient, and the facilitator refuses any payment that would move its own funds. Each payment's fee is capped (`X402_FACILITATOR_MAX_FEE_XLM`). A stolen key could spend that account's XLM on fees, nothing more; the hourly monitor watches its balance.
- **The in-app test USDC faucet pays only the caller's own passkey wallet** (added 22 Dec). Circle's faucet can't pay a contract wallet (`C…`), so `POST /v1/me/faucet` sends a fixed amount of test USDC from `FAUCET_SECRET`'s account to the signed-in person's own passkey wallet, looked up on the server. The caller chooses neither wallet nor amount. One claim per person and per wallet per 24 hours and a daily total for everyone are counted in Postgres under one lock, and a claim is recorded only once its transfer has landed. The key holds test USDC and XLM only and is used for nothing else (the API refuses to start if it matches another key). A stolen key could give away that account's test USDC, nothing more.
- **The passkey relayer pays fees for every wallet.** It holds XLM only and is never a signer, but anyone signed in can make one wallet, and a passkey assertion proves only control of a P-256 key (a script can make one), so a flood of sign-ups could spend its XLM. Wallet creation, prepared transactions and sponsored calls are rate limited per person, and each person's sponsored fees are capped per rolling 24 hours (`PASSKEY_RELAYER_DAILY_XLM_PER_USER`). On top of that, one budget covers everyone: all sponsored fees together are capped per 24 hours (`PASSKEY_RELAYER_DAILY_XLM_TOTAL`), each wallet deploy has its own fee ceiling (`PASSKEY_WALLET_DEPLOY_MAX_XLM`) and each IP address may create a few wallets a day (`PASSKEY_WALLETS_PER_IP_PER_DAY`). So a flood of sign-ups can pause sponsorship for a day but cannot spend more than the total cap. The hourly monitor warns when the relayer runs low.
- **The hosted API holds one treasury key: the demo's.** `API_DEMO_PAYROLL_SECRET` is the treasury of the hosted demo's own registry, never the development one. That registry's admin (the operator) is a different key that stays off every server, and the API refuses to start if they match. The demo business is an employer like any other, so whoever stole its key could invite a payee of their own and pay it from the demo's balance. That costs at most the demo's test USDC. The key can never change anyone's destination, touch another business's payees or set the bank-proof gate. The API also checks each transaction is one `run_payroll` call on that registry before signing, fixes the amounts, spaces runs out (one per 5 minutes, 24 a day), and the treasury holds about 60 test USDC.
- **The contract has no upgrade path.** Fixes need a new deployment with a new contract id.
- **Personal data relies on the database being protected.** Names and bank account numbers are kept out of logs, and the anchor purges quotes and SEP transactions that never became a payout (`ANCHOR_RETENTION_DAYS`). But they are not encrypted column by column, and each service connects with one database role that can read all of its tables. Before mainnet: column encryption for bank details and names, and separate roles for reading and writing.

### Low, to fix before mainnet

From the 21 Dec audit, checked against the code on 22 Dec:

- **x402 passes on the facilitator's error text.** A failed settlement answers 402 with `settlement failed: <reason>`, the facilitator's own wording.
- **The bank-proof attestor list can't rotate.** `payline_bank_proof` fixes Reclaim's attestor address at deployment; a new attestor key means a new deployment.
- **A lost passkey can't be recovered** unless the platform synced it (see above).
- **`payroll_bench` moves any authorizing treasury's USDC.** It is a testnet benchmark, never deployed beside the registry for real money ([`contracts/payroll_bench/README.md`](contracts/payroll_bench/README.md)).

Fixed since the audit: webhooks refuse private, local, NAT64 and 6to4 addresses (`services/api/src/webhooks.ts`); the passkey check compares the assertion's `rpIdHash` with the site (`services/api/src/webauthn.ts`); the anchor refuses `SANDBOX_ASSUME_PAID_AFTER_SECONDS` on a public URL unless `ANCHOR_ALLOW_SANDBOX_ASSUME_PAID=true`; and it refuses to start when the anchor, settler and SEP-10 keys are not three different keys.

**Sign-out ends the session on the server** (fixed 22 Dec). Signing out refuses that token at once on every copy of the API, and for email or Google sign-in it ends the Privy session, so tokens Privy refreshes it with are refused too. "Sign out on every device" refuses every token issued until then and every session PayLine has seen the person use. API keys are revoked from the dashboard.

## Invites by email

An employer types an email, never an address. The API finds the person by the email Privy signed for them (identity token, checked with Privy's keys and tied to the person's own sign-in) and uses the wallet from their own account. Someone who signs up with another person's email cannot claim it: Privy has to have verified it. The on-chain rule is unchanged: only the payee's own key accepts and sets where pay goes.

## Trust model: what each key can and cannot do

The contracts limit what each key can do, but several facts on chain are still one key's word. This is the honest list for the registry (`contracts/payline_registry`), its bank-proof contract and the treasury account.

**Payee owner** (the payee's own wallet). The only key that can set or change where a payee's money goes (`accept_invite`, `set_destination`), and the only key that can commit a payroll receipt for private proofs, choosing its own secret.

**Employer.** Any account. Invites its own payees, removes them and invites removed payees back (`reinvite_payee`), and runs payroll for them from its own balance; a removed payee is paid again only after its owner accepts again with a destination of their choosing. Cannot touch another employer's payees (`NotEmployer`), or set or change any destination.

**Registry admin (operator).** Can, once, require bank proofs (`set_bank_proof`). Nothing else: it cannot invite, pay, set or change any destination, move money, change the config, the fee, the oracle guard or the settler, or upgrade the contract.

**Treasury** (whoever signs for it). Authorizes `run_payroll`, which pays only registered, active payees, to the destinations their owners set, at the split, bank and USDC wallet the preview showed (`expected_*`; any change after the preview stops the run). Every naira leg's rate must pass the oracle guard. With the passkey treasury account, an API key can authorize only `run_payroll` and its transfers, within the daily limit; only the owner passkey can send USDC directly or change the limit.

**Settler** (a hot key on the anchor host). This is the key to watch. It can:

- write a single-payout receipt (`record_payout`) with amounts, rate, quote and bank reference hash of its choosing, as long as the rate passes the oracle guard and it names a non-zero deposit hash. One Stellar transaction may fund several payouts, so the same hash may back more than one receipt. The contract stores the `deposit_tx` it names (`payout_deposit`) but can't read that Stellar transaction, so whether the USDC really arrived is checked by comparing the two off chain;
- mark any `Settled` receipt paid or refunded (`mark_bank_paid`, `mark_refunded`). That also removes it from what the anchor owes in `reserves()`, so a compromised settler can make the anchor's reserves look covered. If the admin has called `set_bank_proof`, marking paid needs a final zkTLS bank proof of the same transfer id; refunds never do;
- choose the holder when committing a *single payout* receipt for private proofs (`commit_receipt`), because a payout has no payee account on chain. Those proofs are custodial (`PRIVATE_RECEIPTS.md`).

It cannot touch payees, destinations, payroll legs, the treasury's money, the fee, the oracle guard, or a receipt's amounts and rates once written (receipts are append-only; only the bank outcome is added, once).

**Rate-feed publisher.** Publishes the naira price the oracle guard compares against. Since 22 Dec it is its own service with its own key, apart from the anchor (which refuses the key in production), and it publishes only the average of CoinGecko and Coinbase when they agree within 1.5% (`docs/ORACLE.md`). A break-in on the anchor alone, or one bad price source, can no longer move the price. The key is still PayLine's: control of both the feed service and the anchor (one VPS on the hosted demo) could publish a matching bad price and quote, and short payees by up to the executed band (700 bps on new deployments, 500 bps on the 21 Dec one) per leg. An independent naira feed is required before mainnet.

**Bank-proof attestor** (Reclaim's key, fixed at deploy). A proof shows the bank accepted (or settled) a transfer of the receipt's amount with the receipt's reference. It does **not** show which account received the naira (`docs/BANK_PROOF.md`). A dishonest attestor could sign a false claim.

**Anchor.** Receives the USDC for naira legs and pays the banks off chain. `reserves().covered` compares its *whole* USDC balance with what it received for open legs; it is a floor, not segregated reserves.

## Supported versions

Only the `main` branch is supported. There are no releases yet.
