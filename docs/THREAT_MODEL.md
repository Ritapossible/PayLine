# Payline threat model

Scope: the code on `main` as of 17 December 2026, run on Stellar testnet with the sandbox anchor and the Nomba bank sandbox. This is a working document for reviewers and judges, not an audit. How to report a problem is in [`SECURITY.md`](../SECURITY.md); the design it describes is in [`ARCHITECTURE.md`](../ARCHITECTURE.md).

## What we protect

| Asset | Why it matters |
|---|---|
| Treasury USDC | The employer's money. Only the treasury's own signature moves it. |
| A payee's destination (naira share, USDC wallet, bank reference) | Redirecting pay is the main way to steal in a payroll system. |
| Receipts | The proof of the rate, the CBN reference, the gap and the fee. They must not change after the fact. |
| Deposits held by the anchor | USDC waiting for a bank payout, or for a refund. |
| Bank account numbers | Personal data. They never go on-chain in the clear. |
| API keys, sessions and webhook secrets | They let someone act as an organization or forge events to its systems. |
| Agent spending limits | They cap what an AI agent can pay through Payline. |
| Passkey wallets | They own a person's pay settings and can hold USDC. Only the owner passkey signs for them. |

## Who can act

| Actor | Trusted for | Not trusted for |
|---|---|---|
| Employer (any account) | Funding its own account, inviting its own payees, signing its own payroll runs | Changing where any payee is paid; touching another employer's payees |
| Payee owner | Their own destination and split | Anyone else's pay |
| Agent payee's own key | Nothing about its pay | Redirecting its own earnings (the contract refuses it) |
| Outside AI agent (x402 or MCP) | Paying a bank account with its own USDC, inside the caps | Anything else; it holds no account with us |
| Payline API | Building unsigned transactions, quotes, webhooks, read-back of receipts | Signing for users: it never holds an employer's or payee's key |
| Sandbox anchor (anchor and settler keys) | Holding deposits, writing payout receipts, marking bank outcomes, refunds | Changing receipt amounts or rates (the contract refuses it) |
| Nomba sandbox, CBN rates API, CoinGecko, Coinbase and Reflector prices, Circle attestation API, x402.org facilitator (when PayLine's own isn't configured), Privy | Their own answers, checked where we can | Deciding a final payout state on their word alone where a check is possible |
| Anyone on the internet | Public reads, keyless quotes within rate limits | Everything else |

## Trust boundaries

1. **Browser or agent to API.** Sessions come from SEP-10 (sign a challenge with a Stellar key) or a Privy access token verified against Privy's JWKS for our app id. API keys (`pl_test_...`) are stored as SHA-256 hashes. Public routes are rate limited per caller.
2. **API to chain.** The API prepares unsigned transactions. It submits a signed envelope only if its hash matches what it prepared, so a client cannot slip in a different call.
3. **Chain itself.** `payline_registry` enforces who may sign each function (`require_auth`) and recomputes all money math. Its config is fixed at construction and it has no upgrade function.
4. **Anchor to bank.** The anchor pays a bank only after reading the matching receipt on-chain and checking it against the quote.
5. **CCTP inbound.** The worker credits treasury funding only after decoding Circle's attested message, checking every field against the intent, and seeing the Stellar transaction succeed.

## Threats and what stops them

| Threat | Mitigation | Where |
|---|---|---|
| Employer, admin or treasury redirects a payee's pay | Only the payee owner can sign `accept_invite` and `set_destination`; the admin, treasury and agent key are refused | `contracts/payline_registry/src/lib.rs`, tests in `src/test.rs` |
| An agent payee redirects its own earnings | An agent payee must name an agent address other than its owner; the agent's key is refused on `set_destination` | same |
| A destination changes between preview and signing, so someone is paid on stale terms | Each payroll leg carries the previewed `naira_bps` and `bank_ref`; a mismatch fails the whole chunk (`DestinationChanged`) | contract |
| The engine sends wrong numbers (fee, split, rate, gap) | The contract recomputes them itself; amounts and rates are bounded and all math is checked | contract, `packages/shared` |
| A wrong CBN reference or an unfair quote reaches a receipt (a bug, or a compromised quote engine) | The contract checks both against an on-chain SEP-40 oracle rate and refuses either if it is more than 5% off, or if a price is stale; the anchor checks the same at quote time and refunds if the contract still refuses. The naira feed is Payline-published on testnet, by its own service and key apart from the anchor, and only when CoinGecko and Coinbase agree within 1.5%; so a compromised anchor alone, or one bad source, cannot move it, but a compromised feed service plus a compromised quote engine could pass a bad rate within the USDC feed's honest leg; an independent naira oracle closes this | `contracts/payline_registry/src/oracle.rs`, `services/anchor/src/oracle-check.ts`, `services/feed/`, `docs/ORACLE.md` |
| The anchor takes in more than it can cover | The contract counts USDC owed on open naira legs in the same call that writes each receipt; `reserves()` compares it with the anchor's USDC for anyone to read. The naira held at the bank partner is not covered yet | contract, `GET /v1/reserves` |
| The anchor claims a bank transfer that never happened, or for a different amount | With bank proofs on, the bank's answer is signed by Reclaim's attestor and `payline_bank_proof` checks it against the receipt's amount and reference before storing it. Limits: one trusted attestor key, the account is not in the claim, and the proof shows acceptance, not settlement | `contracts/payline_bank_proof`, `docs/BANK_PROOF.md` |
| A zkTLS proving call fails after the bank saw the request, and the transfer is sent again | The proved call is the transfer; it is made once with no retry. Only failures before the attestor is contacted fall back to a plain send; anything later is `outcome_unknown` and never resent | `packages/bank-rail/src/bank-proof.ts`, `services/anchor/src/reclaim-prover.ts` |
| A payroll chunk or payout is paid twice | `RunExists`, `DuplicatePayee`, `PayoutExists` | contract |
| A receipt is edited after payment | Receipts are append-only; the bank outcome is set once (`Settled` to `Paid` or `Refunded`) | contract |
| Partial payroll: some payees paid, receipts missing | Payments and receipts are in one Soroban call; any failure undoes the whole chunk. The treasury balance is checked first for a clear error | contract |
| A client submits a different transaction than the one previewed | Submit only accepts an envelope whose hash equals the prepared one | `services/api/src/payroll.ts`, `registry.ts` |
| Bank account numbers exposed on-chain | Only `bank_ref`, an HMAC-SHA256 under `BANK_REF_SECRET`, is stored; a plain hash of a 10-digit account number could be brute-forced | contract types, API |
| Bank paid without USDC having arrived, or for a different amount | Single payouts: the settler pays the bank only after the deposit is seen on Horizon and its receipt is written with `record_payout`. Payroll legs: the anchor reads each receipt on-chain and checks amount, kobo, bank reference and quote id, within the quote window | `services/anchor/src/settler.ts`, `services/anchor/src/payroll.ts` |
| A failed bank payout keeps the user's money | The naira leg's USDC goes back to the payee's own wallet (payroll) or `refund_to` (payout); `mark_refunded` records it | anchor settler, contract |
| A late or wrong-amount deposit is kept | It is refunded, never kept | `services/anchor/src/deposits.ts` |
| An agent drains a bank account or a wallet over x402 | Caps in code: per payout and per rolling 24 hours, counted for the paying wallet (as the facilitator verified it; `refund_to` is caller-chosen, so it is not counted) and the bank account, with advisory locks so two requests cannot both pass | `services/api/src/x402.ts` |
| Enumerating bank account names | Keyless name lookups are limited to 10 a minute per IP (IPv6 by /64). Signed-in name checks, bank-account registration and quotes are limited per organization and per IP, since a new organization costs only a new Stellar key; sign-in itself is limited per IP. The x402 `402` answer and the receipt of an unfunded x402 payout show the account name masked (`A** O*****`). Counts are in Postgres, shared by every copy | `services/api/src/rate-limit.ts` |
| Forged `X-Forwarded-For` to dodge rate limits | The API and MCP server trust forwarding headers only from configured proxies (`API_TRUST_PROXY`, `MCP_TRUST_PROXY`) | `services/api/src/server.ts` |
| Webhook forgery | Deliveries are signed with HMAC-SHA256 over timestamp and body; the SDK's `verifyWebhook()` checks them | `services/api/src/webhooks.ts`, `packages/sdk` |
| Webhook SSRF into our network | https on a public host only; every send re-resolves DNS and refuses private, loopback, link-local, documentation and IPv4-embedding IPv6 addresses (IPv4-compatible and mapped, NAT64, 6to4, Teredo); no redirects | `services/api/src/webhooks.ts` |
| A slow webhook receiver stalling the worker | Each delivery has a hard 10-second deadline for the whole exchange (a receiver that trickles bytes is cut off), at most 8 endpoints are sent to at once, and webhook delivery is its own worker loop, so payout, payroll and funding sync never wait on it | `services/api/src/webhooks.ts`, `services/api/src/main.ts` |
| Two API copies running the worker at once | The worker lock is a Postgres advisory lock on a connection of its own, checked every pass; on loss the process exits for the host to restart it | `services/api/src/main.ts`, `packages/db` |
| Spreadsheet formula injection in CSV exports | Fields that would start a formula are prefixed with `'` | `services/api/src/routes-payouts.ts` |
| One CCTP burn credited twice, or a forged message | One burn hash per intent, Circle's nonce stored with a unique index, every field of the decoded message checked, credit only after `SUCCESS` | `services/api/src/funding.ts`, `packages/chains` |
| A CCTP relay lands twice after a resend | The same signed envelope is resent until its time bounds pass; only then is a new one built | `services/api/src/funding.ts` |
| A forged private-receipt proof | The contract checks the Groth16 proof against a root it produced itself, with Stellar's BN254 host functions | `contracts/payline_registry/src/zk.rs`, `PRIVATE_RECEIPTS.md` |
| A passkey wallet made for a key that doesn't work, or for someone else | The new passkey must sign a fresh one-time challenge for this person, and the API checks the origin, `rpId`, user-verified flag and signature before the relayer deploys anything. One wallet per person | `services/api/src/webauthn.ts`, `services/api/src/passkey-wallets.ts` |
| The passkey relayer used to send something the person didn't approve | The relayer is never a signer on a wallet. It sends only authorization entries that match, field for field, the ones the API prepared for that person's own wallet, and caps the fee it pays | `services/api/src/payroll.ts`, `services/api/src/registry.ts` |
| A wallet's USDC drained by a signer other than the owner | Every USDC transfer out counts against the wallet's on-chain spending limit; calls outside the three rules are refused; only the owner passkey can change the limit or the signers | `contracts/treasury_account` |
| Mainnet use by mistake | Only testnet is configured; the API refuses Circle's mainnet attestation URL; API keys only take the `pl_test_` prefix | config, `services/api/src/keys.ts` |

## Residual risks

These remain open. Each is acceptable on testnet and must be closed before real money.

| Risk | Impact | Plan |
|---|---|---|
| Service keys (treasury, anchor, settler, fees, CCTP relayer, passkey relayer, SEP-10 signing, session, webhook master, bank-ref, account-ref, proof) are env values | A host compromise exposes them | KMS or HSM signers; split duties across separate keys |
| A leaked employer key | Whoever holds it can invite their own payee and pay it from that employer's balance | Passkey smart accounts with daily limits for employers ([`TREASURY_ACCOUNT.md`](TREASURY_ACCOUNT.md)) |
| Employer treasuries are not passkey wallets yet | Employers sign with a browser extension wallet; API keys cannot be given a limited treasury signer | The contract is built ([`TREASURY_ACCOUNT.md`](TREASURY_ACCOUNT.md)); needs a registry deployment with a passkey treasury, then API-key signers |
| A personal passkey wallet has one owner passkey | A lost passkey that was not synced can't sign again; the owner can also raise their own limit | Recovery signer or guardian; the limit is documented as a guard against keys and mistakes, not the owner |
| Passkey relayer pays every wallet's fees | A flood of sign-ups or approvals could drain its XLM (never USDC); a passkey assertion proves control of a P-256 key, not a real device | Per-person rate limits on wallet creation, prepared transactions and sponsored calls, a fee cap per transaction and a daily fee budget per person in Postgres; top-up alerts before real use |
| Single-contribution Groth16 phase 2 | Whoever kept that randomness could forge private-receipt proofs | Multi-party ceremony before any real use |
| Anchor is our own sandbox | It is trusted to hold deposits and run refunds correctly | A licensed anchor, with SEP-24/31 where it applies |
| Settler key can mark a receipt paid or refunded once | A stolen settler key could record a false bank outcome (but not change amounts) | KMS signer; reconcile against the bank's own records |
| Rate limits per IP | A caller with many IPv4 addresses or many /64s gets more | A platform WAF rule; per-account limits at the bank rail |
| Webhook master key | One leak exposes every endpoint secret | Versioned secrets and rotation (`ARCHITECTURE.md`, "Webhooks") |
| No upgrade path in the contract | Fixes need a redeploy and a new contract id | Deliberate for now; reviewed before mainnet |
| Persistent storage grows with every receipt | Rent cost over time | Archival plan in `ARCHITECTURE.md`, "Storage and archival" |
| Nomba sandbox may leave a transfer `pending` without account credentials | Demo payouts can stop short of `paid` | Real Nomba credentials, or `SANDBOX_ASSUME_PAID_AFTER_SECONDS` in sandbox only |

## Not covered here

- Denial of service on Soroban RPC, Horizon or the bank provider.
- The security of the user's own wallet or device.
- Legal and compliance work (licensing, KYC, data protection) needed to move real naira.
