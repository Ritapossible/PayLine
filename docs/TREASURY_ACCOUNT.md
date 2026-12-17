# Passkey wallets and the treasury account

PayLine has a Soroban smart account (`contracts/treasury_account`) whose owner is a passkey, with a spending limit enforced on chain. This page says what it does, what is wired up today, and what is not.

Stellar testnet only.

## Why it exists

People who sign in with email or Google (through Privy) have no Stellar wallet. Before this, they could look around but could not approve anything that needs a signature, such as accepting an invite or choosing where their pay goes, without installing Freighter. Now, right after an email or Google sign-up, and wherever the app says "Link a Stellar wallet", they can make a passkey wallet instead. They approve with a fingerprint, face unlock or screen lock, with no extension. Linking Freighter is still offered next to it.

## What it is built from

The contracts build on OpenZeppelin's [`stellar-accounts`](https://crates.io/crates/stellar-accounts) 0.8.0, used as a crate dependency under its MIT licence. No code from any other project is copied in.

| Contract | What it does |
|---|---|
| `payline_treasury_account` | The smart account: three context rules, set up in its constructor, and no `Default` rule |
| `payline_webauthn_verifier` | Checks a passkey signature: the WebAuthn challenge, the user-present and user-verified flags, and a low-S P-256 signature |
| `payline_ed25519_verifier` | Checks an API key's Ed25519 signature |
| `payline_threshold_policy` | One signer is enough on the payroll rule |
| `payline_spending_limit_policy` | The rolling spending limit on the USDC rule |

The verifiers and policies are deployed once (`pnpm deploy:treasury-kit`) and shared. Each wallet is its own instance of the account code.

## Rules

| Rule | Covers calls on | Who can sign | Policy |
|---|---|---|---|
| owner admin | the wallet itself (limit, API keys, rules) | the owner passkey only | none |
| payroll | the PayLine registry | the owner passkey or an API key | threshold, 1 signer |
| usdc out | the USDC token contract | the owner passkey or an API key | spending limit |

A call that matches none of these is refused. The wallet has no general `execute` and no upgrade function.

## The spending limit

The limit is a **treasury-level** control: a ceiling on how much USDC can leave this one wallet in a rolling window (one day, 17,280 ledgers, by default), whichever signer approved it. It is **not** a per-employee cap and **not** a monthly payout budget for any payee. Those would be a separate feature in the registry, and nobody has asked for it.

Things to know:

- **The owner can change it.** The owner passkey can raise or lower the limit at any time (`set_treasury_limit`, under the owner admin rule). So the limit protects against an API key or a mistake, not against the owner.
- **Every transfer counts.** A USDC `transfer` out of the wallet counts whether it comes straight from a signer or from inside `run_payroll`. A payroll run that would go over the limit fails as a whole, with no partial payment. Other token calls (`approve`, `burn` and so on) are refused under the USDC rule.
- **At most 815 transfers per window.** OpenZeppelin's policy keeps one history entry per transfer in the window and stops at 815, the most that fits in one ledger entry. A payroll of 50 payees uses at most 50.
- **Refusals have codes.** Going over the limit is contract error 3221. PayLine's API reports it as `over_wallet_limit`.

## What is wired up today

**Personal passkey wallets for email and Google users.** This is the part the site uses.

1. The site asks the API for a one-time challenge, makes a passkey in the browser (ES256, user verification required), and has the new passkey sign the challenge.
2. The API checks that signature: the challenge, the site's origin and `rpId`, the flags, and the signature itself. Only then does PayLine's relayer deploy the wallet, with the person's chosen daily limit, and link it to their account as their Stellar address.
3. When they approve something, the API prepares the transaction with the wallet as the one that authorizes the call and the relayer as the fee payer. The browser signs each authorization entry with the passkey (one prompt each). The API checks that every entry is exactly the one it prepared, then the relayer sends it and pays the fee.

The relayer holds XLM only and is never a signer on any wallet, so it cannot move anyone's USDC. It caps the fee it will pay for one transaction.

On a wallet, people can accept invites, set where their pay goes, and change the daily limit on the "Wallet" page.

## What is not built

- **An employer treasury that is a passkey wallet.** The contract supports it: the payroll and USDC rules are written for `run_payroll`. But the deployed registry's treasury is a plain Stellar account, and the registry has no way to switch it (on purpose: no admin path redirects money). Using a passkey treasury needs a registry deployment with the wallet as its treasury.
- **API keys on a wallet ("balance mode").** The contract can add an API key signer that pays within the limit, and `pnpm smoke:treasury-account` tests that. The API and the site do not offer it. API payouts are still funded per payout by deposit (`API.md`, "Funding modes").
- **Sending USDC out of a personal wallet.** A passkey wallet can receive USDC, but the site has no screen to send it on. The site says so where people choose their USDC wallet.
- **Recovery.** The wallet has one owner passkey. If that passkey is lost, and it was not synced by the person's password manager (iCloud Keychain, Google Password Manager and others sync passkeys), the wallet cannot sign again. The employer can invite a new address.
- **Origin binding on chain.** The browser only lets a passkey sign for PayLine's own site, and the API checks the origin when a wallet is made. The on-chain verifier does not check the origin or `rpId`; it checks the challenge, the flags and the signature.

## Testing

| What | Where |
|---|---|
| The contracts: rules, signers, limit refusals, limit changes, refused calls | `cargo test` in `contracts/treasury_account` (CI job `treasury-account`) |
| Client helpers: rule ids, digests, passkey signature data, DER to low-S | `packages/stellar/test/treasury-account.test.ts` |
| API: wallet creation, assertion checks, one wallet per person, signing an invite with passkey entries, refused and changed entries, the limit change, error codes | `services/api/test/passkey-wallets.test.ts` |
| Browser signing with a software passkey | `apps/web/src/lib/passkey.test.ts` |
| On chain, end to end, with a software passkey | `pnpm smoke:treasury-account` (needs `pnpm deploy:treasury-kit` first) |

Not yet done: a run on live testnet (the build sandbox can't reach Soroban RPC) and the passkey flow in a real browser with a real authenticator. Setup steps are in [`DEPLOY.md`](../DEPLOY.md), "Passkey wallets (testnet)".
