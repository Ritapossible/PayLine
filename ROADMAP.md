# Payline roadmap

Payline runs on Stellar testnet today, with naira paid out through the Nomba public sandbox. This roadmap covers what comes next, in order, and what each step needs before it can start. Dates are targets, not promises.

> Live Stellar Testnet settlement · sandbox bank payout

## Where it stands (December 2026)

These all ran live on testnet on 18 and 21 December. Each one has its transactions on [payline.r3ta.xyz/judge](https://payline.r3ta.xyz/judge) and a command that runs it again:

- payroll through the API
- an AI agent paying a bank over x402
- developer payouts with API keys, and refunds
- a passkey treasury account with an on-chain daily spending limit
- private receipts proved with zero knowledge and checked by the contract
- treasury funding from Base Sepolia over Circle CCTP V2
- every naira receipt checked on chain against a SEP-40 oracle rate, and refused if the CBN rate or the quote is more than 5% off ([docs/ORACLE.md](docs/ORACLE.md))
- proof of reserves: the contract's own count of what the anchor owes on open naira legs, against the USDC it holds, readable by anyone
- a standard Stellar anchor (SEP-1, 6, 10, 12, 24, 31 and 38), so other wallets can pay out through Payline. It passes Stellar's own anchor test suite for SEP-1, 10, 12, 31 and 38, and every withdrawal check of SEP-6 and 24, and has paid live on testnet through SEP-6, 24 and 31 ([docs/ANCHOR.md](docs/ANCHOR.md))

Five ways to cheat Payline are refused, on chain or in plain code: redirecting someone else's pay, overspending a leaked key, tampering with a private receipt, an agent going over its cap, and replaying an x402 payment. Two of these, and the reserves, can be checked live from the judge page.

What is still a stand-in:

- **Bank payouts.** The Nomba sandbox takes transfers but never reports a final status, so receipts mark the bank leg as sandbox.
- **Hosting.** The back end (API, anchor, MCP server) is not hosted yet.
- **The naira side.** The anchor holding naira is ours, not a licensed partner's.

## Next: January 2027

### Hosted back end and a public status page
The API, anchor and MCP server will run on one VPS at `api.`, `anchor.` and `mcp.payline.r3ta.xyz`, behind Caddy with automatic TLS. Postgres runs on the same machine, with nightly backups kept off the box. A status page on the site shows each service's `/health`, the latest ledger the anchor has seen, and the demo wallet's balance. This turns on the live payout on `/demo` and `/judge` and the agent-cap check.

### Employer treasury on a passkey wallet
The OpenZeppelin smart account already on testnet becomes the employer's treasury in the product, not only in the smoke test. A finance lead approves a payroll run with a fingerprint, and the account checks the daily limit itself. This needs a registry redeploy that accepts contract addresses as employers; see [`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md).

### API keys as capped on-chain signers ("balance mode")
Each API key becomes a signer on the treasury account with its own spending cap. A leaked key can then spend only up to that cap, and the contract enforces it, whatever our server does.

### Publish the SDKs
`@payline/sdk` goes on npm. A Python SDK follows, generated from the same `openapi.yaml`, with the same drift test.

### Proof of income from payslips
The private-receipt circuit is reused so a payee can prove "paid at least ₦X a month for N months" to a landlord or lender. The proof reveals nothing about the employer, the exact amount or the bank account.

## Then: stronger proofs (Q1 2027)

These make more of each receipt checkable by anyone, so that trusting Payline's servers matters less.

### zkTLS proof that the naira reached the bank
Built on testnet (21 Dec): the anchor sends each Nomba transfer through Reclaim Protocol's zkTLS attestor, and `payline_bank_proof` checks the attestor's signature over Nomba's answer, rebuilds the request from the receipt (amount and reference), and stores the proof next to it ([docs/BANK_PROOF.md](docs/BANK_PROOF.md)). The account number is a secret parameter and never appears. What is left:
- **Final status.** The proof shows the bank accepted the transfer. Proving it settled needs a partner whose status endpoint reports a final status; the Nomba sandbox never does.
- **The account.** Put a salted hash of the account in the claim, so the contract checks it against the receipt's `bank_ref`.
- **More than one attestor.** Accept a claim only when several independent attestors sign it.

- **Done when:** a receipt on testnet carries a proof of the final status that the contract verified, and changing one digit of the account number makes the check fail.

### An independent naira oracle
Built on testnet (21 Dec): the contract reads USDC in dollars from Reflector and the naira in dollars from a SEP-40 feed, and refuses any naira receipt whose CBN or executed rate is more than 5% from their ratio ([docs/ORACLE.md](docs/ORACLE.md)). The naira feed is published by Payline from CoinGecko, because no Stellar oracle carries NGN on testnet. Next, that feed comes from someone else: Reflector's FX feed if it adds NGN, or a feed with several independent publishers. The registry reads any SEP-40 feed, so this is a new deploy with a different feed address, not new code.

- **Done when:** the registry on testnet reads a naira price that no Payline key can write, and the bands narrow to match a licensed partner's spread.

### Proof of reserves for the naira side
Built on testnet (21 Dec): the contract counts what the anchor owes on open naira legs, and `reserves()` compares it with the USDC the anchor holds, with no trust in Payline. What it cannot see is the naira itself: that the partner holds naira to pay with, and that a leg marked paid reached the bank. With zkTLS (above), the anchor proves the partner's balance and each transfer from the partner's own API, and the contract stores each proof next to the count.

- **Done when:** the judge page shows the naira balance proved from the partner's API next to the USDC count, and a leg is marked paid only with a bank-leg proof.

## Later: towards mainnet

### A licensed off-ramp partner in place of the Nomba sandbox
A regulated partner takes USDC and pays the bank itself, so Payline never holds naira. The partner is reached as a Stellar anchor over SEP-31, the way naira anchors such as SlimePay, Linkio or Onafriq work. KYC goes through SEP-12, and every receipt carries a real bank confirmation.

### The Stellar anchor interface on a licensed partner
The anchor already speaks SEP-1, 6, 10, 12, 24, 31 and 38 on testnet ([docs/ANCHOR.md](docs/ANCHOR.md)). For mainnet it moves behind the licensed partner above:
- full identity KYC through SEP-12, not only a bank name check
- real bank confirmations in place of the sandbox
- listing with wallets that discover anchors through `stellar.toml`

### Scheduled payroll
The employer approves a monthly budget once. A spending policy on the treasury account then lets each month's run go out on the set day, within that budget, and only to payees who have already accepted.

### Best-rate routing across anchors
Payline asks several SEP-38 anchors for a firm quote and takes the best one. Every receipt still shows the gap to the CBN rate.

### Statutory deductions
PAYE tax and pension are worked out in plain code. Each is a separate receipt line, never folded into the rate.

### Agent policies on chain
Each agent gets its own smart account with a daily cap and an allowlist of bank accounts. The limits then hold even if the agent's key is stolen. Today's caps are enforced in API code, and this moves them on chain.

### More corridors
Ghana (cedi) and Kenya (shilling and M-Pesa) through local anchors, on the same contract and receipts.

### More funding chains
Solana Devnet and Ethereum Sepolia through CCTP, then mainnet, with a funding screen in the dashboard.

### Accounting exports
Payroll and payout receipts go straight into Xero and QuickBooks, as well as today's CSV.

### An independent audit
The contracts and the money path are audited before any mainnet launch. Mainnet waits for the audit and the licensed partner; see "Regulation and the mainnet path" in the [README](README.md).
