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

**API keys can only run payroll.** When the owner passkey has not signed, the account's `__check_auth` first checks the shape of what is being authorized: the first call must be `run_payroll` on the registry the wallet was set up with, and every other call a USDC `transfer` made by that run. Anything else, including a bare USDC `transfer` to any address, is refused with contract error 4105 (`PayrollOnly`), before signatures or the limit are looked at. A leaked API key can therefore only pay what `run_payroll` pays: payee destinations that only each payee's owner can set. The owner passkey can still send USDC directly, within the same limit.

## The spending limit

The limit is a **treasury-level** control: a ceiling on how much USDC can leave this one wallet in a rolling window (one day, 17,280 ledgers, by default), whichever signer approved it. It is **not** a per-employee cap and **not** a monthly payout budget for any payee. Those would be a separate feature in the registry, and nobody has asked for it.

Things to know:

- **The owner can change it.** The owner passkey can raise or lower the limit at any time (`set_treasury_limit`, under the owner admin rule). So the limit protects against an API key or a mistake, not against the owner.
- **Every transfer counts.** A USDC `transfer` out of the wallet counts whether it comes straight from the owner passkey or from inside `run_payroll`. A payroll run that would go over the limit fails as a whole, with no partial payment. Other token calls (`approve`, `burn` and so on) are refused under the USDC rule.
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

- **An employer paying from a passkey wallet, run live.** Since 23 Dec the registry has no single treasury: each business pays from its own account, and a business with no Stellar sign-in pays from its passkey wallet (the API prepares its invites and runs with the wallet as employer, sent through the relayer). The wallet's payroll and USDC rules are written for `run_payroll`. This path is covered by tests but has not yet run live on testnet.
- **API keys on a wallet ("balance mode").** The contract can add an API key signer that runs payroll within the limit (contract tests), and `pnpm smoke:treasury-account` checks on chain that such a key can't send a bare transfer. The API and the site do not offer it. API payouts are still funded per payout by deposit (`API.md`, "Funding modes").
- **Sending USDC out of a personal wallet.** A passkey wallet can receive USDC, but the site has no screen to send it on. The site says so where people choose their USDC wallet.
- **Recovery in the app.** The contract has an optional guardian (see "Recovery" below), but the API and the site don't offer it yet. Without a guardian, a lost owner passkey that was not synced by the person's password manager (iCloud Keychain, Google Password Manager and others sync passkeys) means the wallet cannot sign again; the employer can invite a new address.
- **Origin binding on chain.** The browser only lets a passkey sign for PayLine's own site, and the API checks the origin when a wallet is made. The on-chain verifier does not check the origin or `rpIdHash`; it checks the challenge, the flags and the signature. OpenZeppelin's `stellar-accounts` 0.8.0 WebAuthn check has no setting for an expected `rpIdHash`, and adding one in PayLine's verifier would change its deploy arguments or key format. A passkey is scoped to its relying party by the authenticator itself, so this is defence in depth, not the main control.

## Post-quantum owner (ML-DSA)

The account's owner (or an API key) can be an **ML-DSA-65** key (NIST FIPS 204, security category 3) instead of a passkey, using the ML-DSA verification Protocol 30 added to the Stellar host. Nothing in the account changes: `contracts/payline_ml_dsa_verifier` is one more verifier, like the passkey and Ed25519 ones.

- **Key data** (stored in the account): SHA-256 of the 1,952-byte public key. OpenZeppelin's `stellar-accounts` 0.8.0 keeps at most 256 bytes per signer, so the account stores a commitment.
- **Signature data** (sent with each approval): the public key, then the 3,309-byte signature, 5,261 bytes in all. The verifier checks the key against the commitment, then calls `verify_sig_ml_dsa_65` on the account's authorization digest.
- **Context:** every signature is made under the FIPS 204 context `payline treasury v1`, so a signature the same key made for anything else is refused.
- **Cost:** an ML-DSA approval is a transaction of about 7 KB; on testnet the transfers cost 0.007 to 0.054 XLM in fees.
- **TypeScript:** `mlDsaKeygen` and `mlDsaSigner` in `@payline/stellar` (`@noble/post-quantum`).

`pnpm smoke:ml-dsa-account` proves it on testnet: an ML-DSA-owned account pays within its limit, is refused over it, raises it and pays again; a different ML-DSA key signing in the owner's name is refused (`ExternalVerificationFailed`, #3003). The verifier's own tests (`cargo test -p payline-ml-dsa-verifier`) sign with RustCrypto's `ml-dsa`, the library the Stellar host uses.

**Not built yet:** the site still makes passkey wallets, and no screen offers an ML-DSA key. Browsers have no ML-DSA authenticator yet, so a post-quantum owner today is a key held by software (a server, a hardware module or a desktop app). The natural first use is the employer treasury's API key ("balance mode", above), where a server signs anyway.

## Recovery

The owner passkey can name a guardian account with `set_guardian(Some(address))` (any Stellar account or contract except the wallet, the registry and the USDC token), or remove it with `set_guardian(None)`.

1. The guardian calls `start_recovery(new_owner)` with a new passkey signer. Nothing changes yet. The new owner can't be the current owner or an API key.
2. For 48 hours (`RECOVERY_DELAY_LEDGERS`, 34,560 ledgers) the owner passkey can call `cancel_recovery()`. Removing the guardian also cancels it. `recovery()` shows the pending one; the `recovery_started` event announces it.
3. After that the guardian calls `finish_recovery()`. The new passkey replaces the old one on all three rules. The rules, policies, API keys and spending limit (and what was already spent in the window) are unchanged.

The guardian can never spend, add keys or change the limit. The trade-off is the usual one: a compromised guardian can take the wallet over if the owner does not cancel within 48 hours, so watch for `recovery_started`.

## Testing

| What | Where |
|---|---|
| The contracts: rules, signers, limit refusals, limit changes, refused calls, API keys limited to payroll, guardian recovery | `cargo test` in `contracts/treasury_account` (CI job `treasury-account`) |
| Client helpers: rule ids, digests, passkey signature data, DER to low-S | `packages/stellar/test/treasury-account.test.ts` |
| API: wallet creation, assertion checks, one wallet per person, signing an invite with passkey entries, refused and changed entries, the limit change, error codes | `services/api/test/passkey-wallets.test.ts` |
| Browser signing with a software passkey | `apps/web/src/lib/passkey.test.ts` |
| On chain, end to end, with a software passkey | `pnpm smoke:treasury-account` (needs `pnpm deploy:treasury-kit` first) |

Not yet done: a run on live testnet (the build sandbox can't reach Soroban RPC) and the passkey flow in a real browser with a real authenticator. Setup steps are in [`DEPLOY.md`](../DEPLOY.md), "Passkey wallets (testnet)".
