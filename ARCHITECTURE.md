# Payline architecture

One payout engine with four ways in: dashboard, REST API (with webhooks and SDK), x402 and MCP. The API contract is in [`API.md`](API.md).

One contract call pays everyone and writes the receipts. Three clients talk to three services; money and receipts settle on Stellar testnet, and the naira side runs in sandbox.

```
 Employer dashboard        Payee app                 Third-party AI agent
 funds treasury,           Stellar wallet,           pays a bank over HTTP
 signs runs                sets split                        |
        | signs run               |                          | 402, sign, retry
        v                         |                          v
 Payroll engine                   | set_destination   x402 gateway
 splits, firm quotes,             | (owner signs)     402 with a firm quote,
 preview, CBN rate                |                   caps per agent per day
        | run_payroll             |                          | settles USDC
 =======v=========================v==========================v============
 Stellar testnet
   payline_registry contract                       USDC treasury and wallets
   payees, owner-only destinations, receipts       Circle testnet USDC
 =================================================================|=======
                                                                  | USDC + quote id
 Naira side, sandbox                                              v
   Nomba sandbox        <---- pays naira ----   Sandbox anchor
   name check, transfers                        SEP-10, SEP-38, payout watcher,
                                                reports bank refs to the contract
```

The employer and agents never touch bank rails directly. USDC settles on-chain first; only then does the sandbox anchor pay the bank and report the reference back to the contract.

## Components

| Component | Path | Job |
|---|---|---|
| Contract | `contracts/payline_registry` | Payees, owner-only destinations, the payroll run, append-only receipts |
| Bank proof contract | `contracts/payline_bank_proof` | Checks a Reclaim zkTLS claim of Nomba's answer against a registry receipt and stores it; immutable, no admin ([docs/BANK_PROOF.md](docs/BANK_PROOF.md)) |
| ML-DSA verifier | `contracts/payline_ml_dsa_verifier` | Post-quantum signer for the treasury smart account: checks an ML-DSA-65 signature with Protocol 30's host function against a SHA-256 commitment to the key; no state ([docs/TREASURY_ACCOUNT.md](docs/TREASURY_ACCOUNT.md#post-quantum-owner-ml-dsa)) |
| Web app | `apps/web` | Next.js landing page, employer dashboard, payee app, developer settings and public receipt pages. Signs in with a Stellar wallet (Freighter, SEP-10) and signs prepared transactions in the wallet; a sample mode shows clearly labelled in-memory data with nothing on-chain |
| Payout API | `services/api` | Sign-in (Privy email/Google or Stellar SEP-10, one account), organizations, API keys, banks and name checks, quotes and payouts through the anchor (SEP-10 + SEP-38 client), status sync, event outbox, x402 for agents with limits in code, keyless agent routes with per-caller rate limits, signed webhooks with retries, receipts checked against the contract, `openapi.yaml` held against the routes in CI |
| MCP server | `services/mcp` | Six tools over the API's keyless routes, streamable HTTP or stdio; holds no wallet and signs nothing |
| Payroll engine | `services/api/src/payroll.ts` | Split, quote, reference rate, preview, build the `run_payroll` call |
| SDK | `packages/sdk` | Typed client from `openapi.yaml`, `verifyWebhook()` |
| Sandbox anchor | `services/anchor` | SEP-1, 6, 10, 12, 24, 31 and 38 ([docs/ANCHOR.md](docs/ANCHOR.md)), payouts with muxed deposit addresses or memo ids, Horizon deposit watcher (an amountless SEP-6 withdrawal is quoted for what arrives), settler (receipt, bank payout through zkTLS, refunds) |
| Naira feed publisher | `services/feed` | Publishes the naira's market price to `payline_rate_feed` for the contract's oracle guard: the average of CoinGecko and Coinbase, only when they agree within 1.5%. Its own process and key, apart from the anchor, which refuses that key in production ([docs/ORACLE.md](docs/ORACLE.md)) |
| Stellar helpers | `packages/stellar` | Testnet network, Soroban invoke/read, contract ScVal encoders, SEP-10, `deploy/testnet.json` |
| Chains | `packages/chains` | Circle CCTP V2 inbound to Stellar: Circle's addresses and domains, the EVM burn calls with the CctpForwarder hook, the V2 message decoder and checks, the attestation API client, and the `mint_and_forward` sender. No bridge of our own |
| Bank rail | `packages/bank-rail` | `BankRail` interface and the Nomba sandbox adapter; final transfer status only from the provider |
| Shared | `packages/shared` | Types, 7-decimal money helpers, rate and gap math, sortable ids |
| Database | `packages/db` | Postgres pool per schema (anchor `public`, API `api`), migrations, bigint columns |
| Scripts | `scripts` | Deploy contract, seed demo accounts, agent demo script |

## Contract: `payline_registry`

Deployed on testnet: [`CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6`](https://stellar.expert/explorer/testnet/contract/CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6) (redeployed 21 Dec with the audit fixes, the rate guard, proof of reserves and the bank-proof gate; the earlier deploys `CA6XG37G…LKL` and `CBLE4GXV…23BT` keep their receipts). Source: `contracts/payline_registry`. No upgrade function, and no function changes the config after the constructor.

### Stored data
- `Config { admin, token, anchor, settler, fee_to, fee_bps, rate_guard }`, set once in the constructor. There is no treasury: every employer pays from its own account. The admin is only the operator (`set_bank_proof`). `rate_guard` names the two SEP-40 feeds, their maximum ages and the two bands ([docs/ORACLE.md](docs/ORACLE.md)).
- `Owed { usdc, kobo, open }`: what the anchor still owes on naira legs, moved only by the contract's own receipt functions; `reserves()` compares it with the anchor's USDC.
- Instance TTL: about 30 days, renewed by any call once below half. Extending a 50 KB contract to the network maximum costs more rent than one transaction may pay.
- `Payee { id, employer, owner, kind: Human | Agent, agent: Option<Address>, accepted, active }`. `employer` is the account that invited it; only that account can pay, remove or reinvite it.
- `Destination { naira_bps, usdc_wallet, bank_ref: BytesN<32> }` under its own key per payee. `bank_ref` is an **HMAC-SHA256** of the bank code and account number under a server-held key (`BANK_REF_SECRET`); a plain hash of a 10-digit NUBAN could be reversed by brute force.
- `Receipt { source: Payroll(run_id, payee_id) | Payout(payout_id), usdc_wallet, bank_ref, gross_usdc, usdc_leg, naira_leg_usdc, ngn_out, executed_rate, reference_rate, reference_date, gap_bps, fee_usdc, quote_id, status: Settled | Paid | Refunded, bank_reference, refund_tx, ledger }`.

### Functions

| Function | Signed by | What it does |
|---|---|---|
| constructor `(admin, token, anchor, settler, fee_to, fee_bps, rate_guard)` | Deployer | Fixed config |
| `invite_payee(employer, owner, kind, agent)` | Employer | Creates an inactive payee of that employer; an agent payee must name an agent address other than its owner |
| `accept_invite(payee_id, destination)` | Owner only | Sets the first destination and activates the payee, so nobody is added against their will |
| `set_destination(payee_id, destination)` | Owner only | Changes the split or accounts; the admin, the employer and an agent's own key are refused |
| `remove_payee(payee_id)`, `reinvite_payee(payee_id)` | The payee's employer | Stops future pay, or invites a removed payee back (paid again only once its owner accepts again); cannot redirect it |
| `run_payroll(employer, run_id, chunk, legs, reference_rate, reference_date)` | Employer | Pays up to 50 of that employer's own payees from its balance and writes every receipt in one call; another employer's payee is refused (`NotEmployer`); one `RunSettled` event with the employer as its first topic |
| `record_payout(record)` | Settler | Receipt for a single payout after its USDC settled |
| `mark_bank_paid(source, bank_reference)` | Settler | `Settled` to `Paid`, once |
| `mark_refunded(source, refund_tx)` | Settler | `Settled` to `Refunded`, once |
| `commit_receipt(source, holder)` | Settler for a payout, payee owner for a payroll leg | Adds a **paid** receipt to the private-receipt tree, once; the receipt itself is unchanged (see `PRIVATE_RECEIPTS.md`) |
| `verify_receipt_proof(proof, claim)` | Anyone | Checks a Groth16 private-receipt proof against a root the contract produced; `true` or `false` |
| `config`, `payee`, `destination`, `receipt`, `run`, `receipt_tree`, `receipt_commitment`, `receipt_path`, `is_known_root` | Anyone | Reads |

### Rules enforced in code
- Destinations change only with the owner's signature (`require_auth`).
- Each payroll leg carries the `naira_bps` and `bank_ref` the employer previewed. If the owner changed either since, the call fails with `DestinationChanged` and the engine re-previews. Nobody is paid on stale terms.
- The contract recomputes the split, fee, executed rate and gap itself; the engine's numbers are not trusted.
- A naira share needs a quote id and a positive naira amount (`MissingQuote`).
- A run chunk runs once (`RunExists`); a payee is paid once per run (`DuplicatePayee`); a payout id is recorded once (`PayoutExists`).
- Receipts are append-only: amounts and rates never change; the bank outcome is set once.
- Before any token moves, `run_payroll` checks the treasury holds the chunk's whole total and refuses with `InsufficientBalance` otherwise. A Soroban call is atomic anyway (a failed transfer or an error undoes every leg and receipt), so this only gives a clear error code (`treasury_short` in the API).
- Rates, USDC amounts and kobo are bounded (each at most 10^15) and all money math is checked, so an absurd value is refused (`InvalidRate` or `InvalidAmount`) instead of overflowing.
- Persistent entries are extended to the maximum TTL on every write.
- USDC amounts use 7 decimals (`i128`); math mirrors `packages/shared` and is tested against the same vectors.

### Storage and archival (plan, not built)
Every payee, destination, run and receipt is a persistent entry, and each write extends it to the maximum TTL. That is fine for the hackathon, but rent grows with every payslip. The plan before mainnet:
- **Receipts in final state** (`Paid` or `Refunded`) older than 12 months are archived off-chain: the engine exports each receipt with its ledger, transaction hash and a SHA-256 of its XDR to a public, append-only store, and the contract stops extending its TTL (a new `archive_receipt(source, hash)` by the settler keeps only the hash). Anyone can still check an archived receipt against the hash and the original transaction on Stellar.
- **Run records** keep only the totals once every leg is final; per-leg detail lives in the receipts.
- **Intermediate data** (anything only needed during a run) moves to temporary storage.
- **Expired entries** can always be restored on Soroban by paying rent again, so nothing is lost if an archive step is missed.
- Removed payees keep their entry, since receipts point at them.

## Payroll run

1. **Read** active payees and their destinations from the contract.
2. **Split** each gross amount into a naira leg and a USDC leg using `naira_bps`. Integer math only; rounding dust goes to the USDC leg.
3. **Quote** one firm payroll quote per naira leg: the anchor sells exactly the naira leg's USDC (`sell_amount`) for a fixed number of kobo, with no fee inside (the contract charges the fee). Keep each `quote_id` and expiry.
4. **Reference** the day's CBN rate (from the quotes, or the CBN feed when no leg has naira) and compute `gap_bps` per leg.
5. **Preview** every leg, the total USDC, the fee and the gaps. Refuse if the treasury is short or the quotes leave less than 60 seconds to sign.
6. **Sign** one `run_payroll` call per 50 payees. The API prepares them unsigned, built one after the other from the treasury's sequence number, with `max_time` 15 seconds before the first quote expires. The treasury signs them in its own wallet and the API sends each one only if its hash matches what it prepared. Inside each call, the contract checks every destination against the preview, pays USDC legs to wallets, sends the naira legs' USDC to the anchor in one transfer, the fee to `fee_to`, and writes one receipt per payee.
7. **Settle off-chain.** The API tells the anchor which legs landed. The anchor reads each receipt on-chain and pays the bank only if it matches the quote (amount, kobo, bank_ref, quote id) and closed before the quote expired (60 seconds grace). It then calls `mark_bank_paid`. The payslip moves from "Settled on Stellar" to "Paid to bank".
8. **Fail safe.** A failed bank payout returns the naira leg's USDC to the payee's own wallet from the receipt, never to the employer, then `mark_refunded`. The fee is not refunded. A leg with no receipt 15 minutes after its quote expired is marked abandoned.
9. **Payslips.** Each landed leg is a payslip, served to the employer and to the payee's owner (agent payees under their owner). One payslip is read back from the contract with `receipt(Payroll(run_id, payee_id))` and compared field by field, the same way as payout receipts, so a payee can check their pay without trusting our database.

## Single payouts (API, dashboard, x402)

1. **Quote:** resolve the account name, get a firm SEP-38 quote, compute the CBN gap and the fee.
2. **Fund:** deposit mode gives the payout its own muxed address on the anchor account (`M...`, the anchor's key plus the payout's 64-bit id), so Stellar itself ties the deposit to the payout. Balance mode, once built, signs a transfer from the treasury with the API key's limited signer (planned; see `API.md`, "Funding modes"). x402 settles the agent's payment through the facilitator as a plain transfer to the anchor account, matched by transaction or sender (see below).
3. **Settle:** the anchor's Horizon stream sees the USDC, the settler writes the receipt with `record_payout`, and the payout moves to `settled`.
4. **Pay the bank:** the bank rail transfers the naira, `mark_bank_paid` adds the reference, the payout moves to `paid` and the webhook fires.
5. **Fail safe:** a deposit after the deadline or a failed bank transfer is refunded to `refund_to`.

## Agent payout over x402

1. `POST /v1/x402/payouts` with `{ amount_ngn, bank_code, account_number, reference, refund_to }`, no payment.
2. The API resolves the account name, gets a firm quote, creates the payout at the anchor and answers `402 Payment Required` with x402 requirements for exactly the quote's total in USDC.
3. The agent checks the name and amount, signs a SEP-41 USDC `transfer` and retries with `PAYMENT-SIGNATURE`.
4. The API verifies through the x402 facilitator (PayLine's own, inside the API, when `X402_FACILITATOR_SECRET` is set, as on the hosted deployment; otherwise x402.org, which refuses payments above 50,000 stroops of fee), reserves against the limits (advisory locks on the paying wallet and the bank account; the refund wallet is not counted, since the caller chooses it), tells the anchor which wallet will pay ("arms" the payout), and has the facilitator settle. After settlement it names the transaction to the anchor.
5. The anchor's watcher sees the token transfer on Horizon, matches it to the payout and the usual path follows: receipt, bank transfer, or refund.

**Why payTo is the anchor's plain G address.** The facilitator checks the transfer event's recipient against `payTo`, and the USDC contract reports the base account there (the muxed id goes in the event data), so a muxed deposit address never verifies (live run, 16 Dec: `invalid_exact_stellar_payload_event_wrong_to`). The anchor therefore matches an x402 transfer by its transaction once named, else by its sender: a wallet can have one armed payout waiting for an unnamed transfer, so the sender is never ambiguous. A plain payment from a wallet that armed nothing (a treasury top-up) is not a deposit. A late or wrong-amount x402 transfer is refunded, never kept.

Caps (₦50,000 a payout, ₦100,000 per rolling 24 hours, in sandbox) and the idempotency `reference` are enforced in the API, in code.

When a payout expires while its x402 payment is `settling` or `unknown` (the facilitator never confirmed), the API releases the hold: it stops counting against the caps and the reference is free again. A payment that did settle keeps counting, even if the payout later expires.

## Treasury funding over CCTP

The treasury can be funded with USDC from Base Sepolia or Ethereum Sepolia through Circle's CCTP V2, burned there and minted natively on Stellar: no wrapped asset and no bridge of ours. Every address, domain and format comes from Circle's docs; the table and links are in `DEPLOY.md`. Testnet only. The `payline_registry` contract is unchanged: the USDC simply arrives in the treasury account the contract already pays from.

```
 Employer's EVM wallet          PayLine API + worker                Circle                 Stellar testnet
 ---------------------          --------------------                ------                 ---------------
 POST /v1/funding/cctp  ----->  intent (pending), two unsigned
                                calls: approve, depositForBurnWithHook
 signs both, burns USDC  ---------------------------------------->  TokenMessengerV2
 POST .../{id}/burn      ----->  links the tx hash (unique)
                                 polls /v2/messages/{domain}  <----  attestation
                                 decodes + checks the message
                                 (attested, nonce unique)
                                 relayer sends mint_and_forward  ------------------------->  CctpForwarder
                                                                                              mints, forwards
                                 getTransaction = SUCCESS  <---------------------------------  to the treasury
                                 (received: credit counted)
```

1. **Intent.** `POST /v1/funding/cctp { source_chain, amount_usdc, reference }`, employer only. The `reference` is the idempotency key (unique per organization). The API answers with the two calls for the employer's own wallet: `approve(TokenMessengerV2, amount)` on the chain's USDC, then `depositForBurnWithHook(amount, 27, forwarder, usdc, forwarder, maxFee, minFinalityThreshold, hookData)`. PayLine holds no source-chain key.
2. **Hook data.** Inbound CCTP to Stellar goes through Circle's CctpForwarder: `mintRecipient` and `destinationCaller` are both the forwarder (as bytes32), and `hookData` tells it where to forward. Layout, per Circle: 24 zero bytes, `uint32` version `0` at byte 24, `uint32` length at byte 28, the recipient strkey in UTF-8 from byte 32. PayLine appends `payline:<intent id>` after the strkey, so the attested message itself names the intent.
3. **Burn.** The employer sends both transactions and posts the burn hash to `POST /v1/funding/cctp/{id}/burn`. A hash can link to one intent only (unique per source domain).
4. **Attestation.** The worker asks Circle's attestation API (`GET /v2/messages/{sourceDomain}?transactionHash=`) every 5 seconds, doubling to a minute. A transaction with more than one CCTP message is refused (`ambiguous_burn`).
5. **Check.** Before relaying, the worker decodes the raw V2 message (header: destination domain at byte 8, nonce at 12, destinationCaller at 108, body at 148; burn body: burnToken at 4, mintRecipient at 36, amount at 68, maxFee at 132, feeExecuted at 164, hookData at 228) and refuses it unless it goes to domain 27 from the intent's domain, mints to the forwarder, burns the chain's USDC, burns exactly the intent's amount with a fee within its maximum, and forwards to this treasury for this intent. Circle's nonce is stored with a unique index, so one message can never be credited to two intents (`nonce_used`). The intent becomes `attested`; its credit is `(amount - feeExecuted) * 10` (CCTP moves 6 decimals, Stellar USDC has 7).
6. **Receive.** The relayer (`CCTP_RELAYER_SECRET`, XLM only) builds `mint_and_forward(message, attestation)` on the forwarder, stores the signed envelope and its hash before sending, and sends it. Until the hash shows on the ledger it resends the same envelope; only after its time bounds pass (plus 30 seconds) does it build a new one, so it can never land twice.
7. **Credit.** The intent becomes `received` only when `getTransaction` reports `SUCCESS`, with the ledger and a stellar.expert link. A failed transaction is `receive_failed`. If the forwarder refuses the call (`receive_refused`), someone else may already have relayed the message (anyone can); the message says to check the treasury's balance before trying again.

**What is not built.** Solana as a source (Circle's V2 programs are listed in `DEPLOY.md`; it needs its own burn instruction builder), a dashboard screen, and a reconciliation that reads the treasury's balance change for `receive_refused` intents. Mainnet stays off: the API refuses Circle's mainnet attestation URL.

**Smoke path.** With mocked attestations, `pnpm --filter @payline/api test` runs the whole path (`test/funding.test.ts`): a message built from the intent, Circle's offsets, every check, relay, resend, rebuild and credit only on success. Live on testnet, `pnpm --filter @payline/api smoke:funding` signs in as the treasury, creates an intent, burns test USDC from Circle's faucet on Base Sepolia with `CCTP_SMOKE_EVM_KEY` (a throwaway test wallet on your own machine, never on a server), links the burn and waits for `received`, printing the Stellar transaction. It needs the API running with `CCTP_RELAYER_SECRET` set.

## Webhooks

1. **Outbox.** Every payout change writes its event (with a sequence number and a snapshot of the payout) in the same transaction as the change. The same transaction adds one delivery row for each active endpoint of the organization that wants that event type, so nothing is lost between the change and the send.
2. **Deliver.** The API worker sends due deliveries every few seconds: signed with `Payline-Signature` (HMAC-SHA256 over `"<t>.<body>"`), one endpoint's deliveries in turn, different endpoints side by side. A delivery waits while an earlier one for the same endpoint and payout is still pending, so a receiver never sees `payout.paid` before `payout.settled`.
3. **Retry.** A non-2xx answer, timeout (10 seconds) or network error is retried after 30 seconds, doubling up to an hour, for 24 hours; then the delivery is `failed` and the next event goes.
4. **Secrets** are derived, never stored: `whsec_` plus an HMAC of the endpoint id under `API_WEBHOOK_SECRET`. The secret is shown once when the endpoint is created.
   *Trade-off.* A database leak alone cannot forge deliveries, because no secret is in the database. The cost is that `API_WEBHOOK_SECRET` is a master key: if it leaks, every endpoint's secret is exposed, and rotating it changes every secret at once. Storing a random secret per endpoint would flip that (a database leak exposes them all). We keep derivation and treat `API_WEBHOOK_SECRET` like a signing key: only in the API's secret store, never logged.
   *Rotation plan (not built).* Add a `secret_version` to each endpoint and derive from `endpoint id + version`. Rotating one endpoint bumps its version and, for 24 hours, signs with both secrets (two `v1=` values in the header) so the receiver can switch over. Rotating the master key keeps the old one for the same overlap, re-derives under the new one, and asks owners to fetch their new secrets.
5. **SSRF guard.** URLs must be https on a public host. Each send resolves the host through a lookup that refuses private, loopback, link-local and IPv4-mapped private addresses, so a DNS change after registration cannot reach the internal network. Redirects are not followed.

## MCP server

`services/mcp` turns the six tools in `API.md` into calls to the keyless routes (`/v1/banks`, `/v1/public/...`, `/v1/x402/...`). It has no database, no keys and no wallet. `create_payout` returns the x402 requirements from the API's 402; the agent's own wallet signs the USDC transfer and sends it back through the same tool, and the API settles it with the usual limits. The HTTP transport is stateless (a fresh server per request), so it scales like any web handler; stdio serves local clients. The API's per-caller limits see each agent's address because the MCP server forwards it, and the API trusts that header only from addresses in `API_TRUST_PROXY`. Behind a platform proxy both services trust one hop (`1`), so a forged `X-Forwarded-For` changes nothing; there the API counts the MCP server's address, and agents coming through it share one count, which is stricter, never looser. Deployment is in `DEPLOY.md`.

## Receipt proof

`GET /v1/receipts/{id}` puts our record next to the contract's. The API simulates the contract's public `receipt(Payout(id))` call over Soroban RPC (`STELLAR_RPC_URL`), with the SDK's all-zero account as the source, so nothing is signed and no account or key is involved. The on-chain id is the muxed id of the payout's deposit address. It compares the naira amount, USDC paid, fee, both rates, the reference date, the gap and the anchor's quote id, and answers `verified`, `mismatch` (with the fields), `not_written` or `unavailable`. Reads are cached: a paid or refunded receipt for 6 hours (the contract sets the outcome once), anything else for 15 seconds. An RPC outage never hides the receipt.

## Private receipts

Optional and additive: a paid receipt can be committed to an on-chain Poseidon Merkle tree (depth 16) whose leaf the contract computes from the stored receipt, and the holder of a secret can then prove with Groth16 that a receipt in the tree has a rate, fee and naira amount inside chosen bands, a given CBN date and a gap below a bound, without naming the payee, payout or bank account. The contract verifies with Stellar's BN254 host functions and hashes with its Poseidon permutation. The anchor commits paid payouts when `PROOF_SECRET` is set; `GET /v1/receipts/{id}/private-proof` proves. Design, what stays public, trusted setup and the testnet walkthrough: `PRIVATE_RECEIPTS.md`.

## Bank proof

Optional: with `RECLAIM_ORG_SECRET` and `BANK_PROOF_CONTRACT_ID` set, the anchor wraps the Nomba rail in `ProvingRail` (`packages/bank-rail/src/bank-proof.ts`). Each transfer for a receipt is sent once through Reclaim's attestor with the reference `pl-po-<payout>` or `pl-pr-<run>-<payee>`, and the signed claim is stored on the payout or leg. A worker step (`services/anchor/src/bank-proofs.ts`) submits it to `payline_bank_proof.prove_transfer`, which reads the receipt from the registry, rebuilds the claim, recovers the attestor and stores the proof. Best effort: a payout is paid whether or not its proof is on chain. Design and limits: [docs/BANK_PROOF.md](docs/BANK_PROOF.md).

## Rate receipt

```
gap_bps = (reference_rate - executed_rate) / reference_rate * 10000
```

Naira per US dollar. A positive gap means the payee got fewer naira than the CBN rate. The fee is a separate line, never inside the rate. The engine stores the CBN rate, its date, the source URL and a hash of the fetched page, so anyone can re-fetch the page for that date and compare.
