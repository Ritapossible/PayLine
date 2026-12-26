# Payline platform API

One payout engine, four ways in. Each surface calls the same quote, settle, bank-payout and receipt code, so the rules and the receipts are the same whoever pays.

| Surface | For | Auth | Funding |
|---|---|---|---|
| Dashboard | Businesses and individuals | Sign in with Privy (email or Google) or a Stellar wallet (SEP-10); approve money with a linked Stellar wallet such as Freighter, or a passkey wallet made on the site (email and Google users) | Their own treasury account |
| REST API + webhooks + TypeScript SDK | Developers | API key (`Authorization: Bearer pl_test_...`) | A per-payout deposit (deposit mode); balance mode is planned |
| x402 endpoint | AI agents with no account | None; the payment is the auth | The agent's own USDC, paid inside the request |
| MCP server | AI assistants (Claude, ChatGPT and others) | None for quotes; payment over x402 | Same as x402 |

Base URL (testnet): `https://api.payline.r3ta.xyz/v1` (live once the API is hosted; until then run it locally at `http://localhost:8788/v1`). Every response carries `"network": "stellar:testnet"`.

## Core objects

### Quote

A firm price for paying a fixed naira amount to a resolved bank account. A quote moves no money.

```json
{
  "id": "qt_01JF...",
  "amount_ngn": "50000.00",
  "pay_usdc": "31.6402100",
  "fee_usdc": "0.1582011",
  "total_usdc": "31.7984111",
  "executed_rate": "1580.2500000",
  "reference_rate": "1600.0000000",
  "reference_date": "2026-12-14",
  "gap_bps": 123,
  "bank": { "code": "058", "name": "Guaranty Trust Bank", "account_number": "******6789", "account_name": "ADA OKAFOR" },
  "expires_at": "2026-12-15T10:05:00Z"
}
```

- `account_name` comes from the bank before any money moves. Callers should compare it with what they expect and stop on a mismatch.
- `fee_usdc` is always a separate line; `executed_rate` never includes it.
- USDC amounts are strings with 7 decimals; naira amounts are strings with 2.

### Payout

One naira payment to one bank account, created from a quote.

| Status | Meaning |
|---|---|
| `awaiting_funds` | Created. Waiting for the deposit (deposit mode) or the treasury signature (balance mode) |
| `funded` | The exact USDC arrived; the on-chain receipt is being written |
| `settled` | USDC settled on Stellar; receipt written on-chain |
| `paying_bank` | The bank transfer is in progress |
| `paid` | The bank confirmed; `bank_reference` is set |
| `expired` | Funds did not arrive before `funds_deadline`; nothing moved |
| `refunding` | The bank refused; the USDC is on its way back to `refund_to` |
| `refunded` | The bank payout failed; USDC went back to `refund_to` |
| `needs_support` | Something unexpected happened; do not pay again. Not final: once PayLine's operator has looked into it, the payout moves on (to `paid` or `refunded`), and that change is sent by webhook too |

```json
{
  "id": "po_01JF...",
  "status": "paid",
  "quote_id": "qt_01JF...",
  "reference": "invoice-2291",
  "amount_ngn": "50000.00",
  "total_usdc": "31.7984111",
  "funding": { "mode": "deposit", "deposit_address": "MBHT4F...AAAAAAAAAAAAE", "asset": "USDC", "amount": "31.7984111", "funds_deadline": "2026-12-15T10:05:00Z" },
  "refund_to": "GB...",
  "stellar_tx": "8d0ac319...",
  "receipt": { "contract_id": "C...", "tx": "28df3a8c...", "url": "https://stellar.expert/explorer/testnet/tx/28df3a8c..." },
  "refund_tx": null,
  "bank_reference": "API-TRANSFER-613BB-...",
  "bank_transfer_id": "API-TRANSFER-613BB-...",
  "failure": null,
  "settlement": "Live Stellar Testnet settlement · sandbox bank payout",
  "created_at": "2026-12-15T10:00:12Z",
  "updated_at": "2026-12-15T10:01:40Z"
}
```

### Payroll run

A batch of payouts and USDC legs to registered payees, settled by one `run_payroll` call per 50 payees. Payees' destinations come from the contract, never from the request.

### Payee

A person or agent registered to an employer. The payee's owner sets the split and destinations with their own signature; the API can read them but never change them.

## Payroll

Any business account runs payroll for its own team. It pays from its own account: the signed-in person's Stellar sign-in, or else their passkey wallet. That account is fixed for the business on its first invite or run, and only someone who holds it can run payroll for that business later. The contract keeps businesses apart: each payee belongs to the employer that invited it, and a run pays only the signing employer's payees, from that employer's balance. Payees and individual accounts get 403. Every payroll route needs a signed-in person, never an API key, because every change is signed by a person's own Stellar key.

The API never signs. Each change comes back as a **prepared transaction**: `source` is the account that must sign, `xdr` the unsigned envelope, `max_time` when the network stops accepting it. Sign the `xdr` unchanged in a wallet and send it with `POST /v1/transactions/{id}/submit`. The API sends it only if its hash is exactly the one it prepared, so nobody can slip a different call through. Sending it again is safe. A transaction that fails on-chain comes back `failed` with an `error_code` (`destination_changed`, `payee_not_ready`, `already_paid`, `treasury_short`, `rejected`).

1. **Invite.** The employer prepares `POST /v1/payees` and signs it with its own account. The payee's id is on the transaction once it lands.
2. **Accept.** The owner signs in with the owner account, registers their bank account (`POST /v1/bank-accounts`, name checked by the anchor), and prepares `POST /v1/payees/{id}/accept` with their split. Only the owner gets this transaction, and only the owner's signature makes it valid. A destination with no naira share needs no bank account.
3. **Preview.** `POST /v1/payroll-runs` with gross amounts. Payline reads each destination from the contract, splits it, adds the 0.5% fee on top, gets a firm quote for each naira share, checks the treasury balance and prepares one `run_payroll` per 50 payees. A payee who has not accepted is refused (`payee_not_ready`), and so is a treasury that is short (`treasury_short`).
4. **Sign and send.** Sign every chunk with the treasury and send them in order before `max_time`, which is 15 seconds before the first quote expires. A chunk is refused on-chain if a payee changed their destination since the preview; preview again.
5. **Follow.** `GET /v1/payroll-runs/{id}`. Run status: `awaiting_signature`, `in_progress`, `settling`, `completed`, `partial`, `needs_support`, `failed` or `expired`. Leg status: USDC-only legs are `paid` once their chunk lands; naira legs go `settling`, `paying_bank`, `paid`, or `refunding` and `refunded` (the naira share returns to the payee's own wallet if the bank fails).
6. **Payslips.** `GET /v1/payslips` lists each payee's pay from runs that landed: gross, the USDC sent to their wallet, the naira received, the executed rate next to the CBN rate with `gap_bps` and a plain sentence, the fee (paid by the employer on top, never taken from the pay), the bank account and reference, and the transaction. The employer sees every payslip and can filter with `payee_id`; a payee signed in with their own Stellar account sees only theirs, and an owner also sees their agent payees'. `GET /v1/payslips/{id}` adds `on_chain`: the contract's own receipt read with `receipt(Payroll(run_id, payee_id))`, compared field by field (`verified`, `mismatch`, `not_written`, `unavailable`, as for payout receipts below).

## Funding modes

- **Balance mode (planned, not wired to the API yet).** Today `POST /v1/payouts` accepts only `funding_mode: "deposit"`. The smart account for it is built ([`docs/TREASURY_ACCOUNT.md`](docs/TREASURY_ACCOUNT.md)): a treasury owned by a passkey, where an API key can be added as an Ed25519 signer. Such a key may sign only the registry's `run_payroll` (and the USDC transfers that call makes), within an on-chain spending limit the owner sets (for example 500 USDC a day); any other call it signs, a bare USDC transfer included, is refused by the account (`PayrollOnly`, #4105). The limit is treasury-level: it caps what leaves the treasury, not what any one payee is paid. What is missing is the API side: adding the key's signer when a key is created, signing payroll runs with it, and an employer treasury that is such an account (it needs the registry and treasury kit redeployed). Single payouts in balance mode would need the account to allow them too. Revoking the key would remove the signer.
- **Funding over CCTP (testnet).** USDC moves from Base Sepolia or Ethereum Sepolia to Stellar with Circle's CCTP V2. It lands in the treasury for the employer, and in the signed-in person's own passkey wallet for anyone else; the caller never names the destination. The dashboard's **Add USDC from Base** page does this with any browser EVM wallet (MetaMask, Coinbase Wallet). `POST /v1/funding/cctp` gives the two calls their own wallet signs (approve, then `depositForBurnWithHook` to Circle's CctpForwarder on Stellar), they post the burn hash, and PayLine relays Circle's attested message. An intent is `received`, and its USDC counted, only once the Stellar transaction is confirmed. Off unless the API has `CCTP_RELAYER_SECRET`. How it works: `ARCHITECTURE.md`, "Treasury funding over CCTP".
- **Deposit mode.** No treasury needed. Each payout gets its own **muxed address** (`M...`) on the anchor account, so deposits are matched to payouts by Stellar itself, with no memo to forget. The payer sends exactly `total_usdc` before `funds_deadline`.

## REST endpoints

| Method and path | What it does |
|---|---|
| `GET /v1/banks` | Nigerian banks and their codes |
| `POST /v1/bank-accounts/resolve` | `{ bank_code, account_number }` to `{ account_name }` |
| `POST /v1/quotes` | `{ amount_ngn, bank_code, account_number }` to a Quote (`amount_ngn` is a string, up to 2 decimals) |
| `GET /v1/quotes/{id}` | One quote |
| `POST /v1/payouts` | `{ quote_id, reference, funding_mode?, refund_to? }` to a Payout: 201 when created, 200 for a repeat of the same request. `funding_mode` is `deposit` until balance mode ships with the dashboard |
| `GET /v1/payouts/{id}` | One payout, read fresh from the anchor until it is final |
| `GET /v1/payouts?status=&cursor=&limit=` | Payouts of the organization, newest first; `next_cursor` for the next page (limit 1 to 100, default 25) |
| `GET /v1/payouts.csv?from=&to=` | Export for accountants: whole UTC days, `to` inclusive, default the last 31 days, at most 366 days. Fields that a spreadsheet would read as a formula are prefixed with `'` |
| `GET /v1/payees`, `GET /v1/payees/{id}` | Payees read from the contract: all of them for the employer, only their own for anyone else (Payroll below). Contract reads are reused for up to 30 seconds (a change made through the API shows at once); 30 lists a minute per organization |
| `POST /v1/payees` | `{ owner, kind, agent? }` to an invite for the admin to sign |
| `POST /v1/payees/{id}/remove` | A `remove_payee` transaction for the business that pays this payee to sign. Later runs pay them nothing; past receipts and payslips stay. `409 payee_state` if already removed |
| `POST /v1/payees/{id}/reinvite` | A `reinvite_payee` transaction for that business to sign, for a removed payee. They stay unpaid until their owner accepts again and chooses the destination |
| `POST /v1/payees/{id}/accept`, `PUT /v1/payees/{id}/destination` | `{ naira_bps, usdc_wallet, bank_ref? }` to a destination for the payee's owner to sign. Nobody else gets one |
| `POST /v1/bank-accounts` | `{ bank_code, account_number }` to `{ bank_ref, bank_name, account_number, account_name }`: the account checked by the anchor, under its on-chain `bank_ref` |
| `POST /v1/payroll-runs` | `{ lines: [{ payee_id, gross_usdc }] }` to a previewed run with firm quotes and one prepared `run_payroll` per 50 payees |
| `GET /v1/payroll-runs`, `GET /v1/payroll-runs/{id}` | Runs with each leg's status, from Stellar and the anchor |
| `GET /v1/payslips?payee_id=&cursor=&limit=`, `GET /v1/payslips/{id}` | Payslips (legs of runs that landed), newest first: every payee's for the employer, only their own payees' for anyone else; one payslip carries its on-chain proof (Payroll below) |
| `GET /v1/treasury` | The account this business pays payroll from, its USDC balance and the fee in bps |
| `POST /v1/funding/cctp` | `{ source_chain, amount_usdc, reference }` to a funding intent with the two source-chain calls for the employer's wallet: 201 when created, 200 for a repeat. `source_chain` is `base_sepolia` or `ethereum_sepolia`; `amount_usdc` has at most 6 decimals |
| `GET /v1/funding/cctp`, `GET /v1/funding/cctp/{id}` | Funding intents and their status: `pending` (waiting for Circle), `attested`, `received` (in the treasury, with the Stellar transaction) or `failed` with a code. Circle is asked again with growing pauses (5 seconds, doubling to 2 minutes); a burn still unattested 24 hours after it was linked fails with `attestation_timeout`. At most 10 intents in progress per organization (`too_many_funding_intents`) |
| `POST /v1/funding/cctp/{id}/burn` | `{ tx_hash }` links the source-chain burn; one burn per intent, one intent per burn (`burn_already_linked`) |
| `POST /v1/funding/cctp/{id}/retry` | Tries the Stellar mint again for a transfer that failed with `receive_refused`; `account_not_ready` while the account still has no USDC trustline |
| `GET /v1/transactions/{id}`, `POST /v1/transactions/{id}/submit` | A prepared transaction. When its `sign_with` is `transaction`, send it signed (`{ envelope }`). When it is `auth_entries` (a passkey wallet), send `{ auth }`: each authorization entry from the prepared transaction, unchanged except for the passkey's signature, in order. PayLine's relayer then sends it and pays the fee |
| `GET /v1/receipts/{id}` | A payout's rate receipt with its on-chain proof (`id` is the payout id; see Receipts below) |
| `GET /v1/receipts/{id}/private-proof` | A zero-knowledge proof of the paid receipt's rate band, CBN date, gap bound, fee bound and naira band that names no payee, payout or bank (see Private receipts below) |
| `POST /v1/webhook-endpoints` | `{ url, events? }` to an endpoint and its signing secret, shown once (dashboard sign-in only) |
| `GET /v1/webhook-endpoints`, `DELETE /v1/webhook-endpoints/{id}` | List endpoints; disable one (its pending deliveries are cancelled) |
| `GET /v1/webhook-endpoints/{id}/deliveries` | Recent deliveries: status, attempts, last HTTP status or error, next attempt |

### Keyless routes

These need no key, for agents and the MCP server. Each is limited per caller IP (`429 rate_limited`, with a `Retry-After` header and a message that say when to try again): name checks 10 a minute, prices 30, x402 payout creation 30, reads 120. IPv6 callers are counted by their /64. x402 payout requests without a payment (each a firm quote at the anchor) are also capped across every caller together, 300 a minute by default (`API_KEYLESS_QUOTES_PER_MINUTE`).

Signed-in and API-key routes are limited per organization too: quotes 60 a minute, name checks and bank-account registration 30, payroll previews 10, payee lists 30 (`429 rate_limited`). The routes that reveal an account holder's name (name checks, bank-account registration, quotes) are also limited to 60 a minute per caller IP across organizations, and sign-in (`GET` and `POST /v1/auth/stellar`, `POST /v1/me/sign-in-methods`) to 30 a minute per IP, because a new sign-in makes a new organization. Counts live in Postgres, so they hold across every copy of the API.

| Method and path | What it does |
|---|---|
| `GET /v1/banks` | Nigerian banks and their codes |
| `POST /v1/public/bank-accounts/resolve` | `{ bank_code, account_number }` to `{ bank_code, bank_name, account_number, account_name }`, with the number masked |
| `GET /v1/public/price?amount_ngn=` | Indicative price from the anchor's SEP-38 `GET /price`: `pay_usdc`, `fee_usdc`, `total_usdc`, `indicative: true`. Creates no quote; the firm price comes with the x402 payout |
| `POST /v1/x402/payouts`, `GET /v1/x402/payouts/{id}` | Agent payouts over x402 (below) |
| `GET /v1/public/receipts/{id}` | Any payout's rate receipt with its on-chain proof, by payout id (dashboard, API-key and x402 payouts alike), in the shape of `GET /v1/receipts/{id}`. The id is the link to share with a payee. Answers only once the receipt is written on-chain (`404` before, as for an unknown id). Served from the last state the worker read, and the same answer is reused for up to 30 seconds per id (`on_chain.checked_at` says when it was checked) |
| `GET /v1/x402/payouts/{id}/receipt` | The payout's rate receipt: executed rate, CBN rate and its source, `gap_bps` with a plain sentence, the fee on its own line, the masked bank account, the bank reference and the on-chain receipt (`null` until the settler writes it). Until the payout is funded the account holder's name is masked (`A** O*****`) |

Behind a proxy, set `API_TRUST_PROXY` so limits count the forwarded caller, not the proxy: `1` behind one platform proxy such as Railway's (a forged `X-Forwarded-For` changes nothing), or the addresses of the proxies in front. `true` believes the leftmost forwarded address and only suits a proxy that overwrites the header. See `DEPLOY.md`.

Keys are self-serve in the dashboard (Settings, Developers). `pl_test_` keys only exist on testnet.

## Accounts and sign-in

| Method and path | What it does |
|---|---|
| `GET /v1/auth/methods` | Which sign-in methods this server has on (`privy`, `stellar`), and whether it offers passkey wallets (`passkey_wallet`) |
| `GET /v1/auth/stellar?account=G...` | SEP-10 challenge to sign |
| `POST /v1/auth/stellar` | `{ transaction }` (signed challenge) to `{ token }`, valid 1 hour, single use per challenge |
| `GET /v1/me` | The signed-in user, their sign-in methods and organization |
| `POST /v1/me/sign-in-methods` | `{ token }` of the other method (Privy or Stellar) to link it |
| `POST /v1/me/sign-out` | Ends this session on the server: the token is refused at once (for email or Google, the whole Privy session). `204`; API keys get `403` |
| `GET /v1/me/faucet` | Whether the signed-in person can claim test USDC for their passkey wallet now: the wallet, the amount, when they may claim again, and whether the faucet has any left today. Only when the server runs the faucet (`FAUCET_SECRET`) |
| `POST /v1/me/faucet` | Sends a fixed amount of test USDC (25 by default) to the signed-in person's own passkey wallet; the caller chooses neither. One claim per person and per wallet per 24 hours, under a daily total for everyone. `201` with the transaction; `404` without a passkey wallet, `429` when already claimed or spent for today, `503` if it did not land (nothing recorded) |
| `POST /v1/me/sign-out-everywhere` | Ends every session of the signed-in person, on every device, this one included. `204` |
| `PATCH /v1/organization` | `{ name }` |
| `PUT /v1/organization/kind` | `{ kind: "business" \| "individual" }`. Chosen at the first sign-in (`organization.kind` is `null` until then), changeable in Settings |
| `POST /v1/me/email` | `{ identity_token }` (Privy's identity token) records the email Privy verified for this person. Only a token for one of the person's own Privy sign-ins counts; `409 email_in_use` if another account has the email |
| `GET /v1/me/invites` | Businesses that invited this person's verified email, with each invite's state |
| `GET /v1/email-invites`, `POST /v1/email-invites` | A business's open invites; invite `{ email, name? }` (business accounts only, one open invite per email, at most 200). States: `waiting_for_signup`, `waiting_for_wallet`, `ready`, `sent` |
| `DELETE /v1/email-invites/{id}` | Cancels an invite. `204` |
| `POST /v1/email-invites/{id}/send` | For the payroll employer, once the invitee has a wallet: the `invite_payee` transaction for the invitee's own address (their passkey wallet, else their Stellar sign-in), for the employer to sign |
| `GET /v1/api-keys`, `POST /v1/api-keys`, `DELETE /v1/api-keys/{id}` | List, create (`{ name, daily_limit_ngn?, daily_limit_usdc? }`, secret returned once), revoke |
| `PATCH /v1/api-keys/{id}` | `{ daily_limit_ngn?, daily_limit_usdc? }` sets or (with `null`) clears a key's daily limits |
| `POST /v1/passkey-wallet/challenge` | A one-time challenge, valid five minutes, for a new passkey to sign |
| `POST /v1/passkey-wallet` | `{ credential_id, public_key, challenge, authenticator_data, client_data_json, signature, daily_limit_usdc }` (base64url, except the limit) to a new passkey wallet, linked as this person's Stellar address. The server checks the passkey's signature, origin and user verification first. One per person; refused if a Stellar wallet is already linked |
| `GET /v1/passkey-wallet` | The wallet: its address, passkey, rules and current daily spending limit |
| `PUT /v1/passkey-wallet/limit` | `{ daily_limit_usdc }` to a `set_wallet_limit` transaction for the passkey to sign (`sign_with: auth_entries`) |
| `POST /v1/passkey-wallet/registry` | For a wallet made for an earlier registry (`registry_current: false`): a `connect_wallet_registry` transaction that adds a payroll rule for the current one, for the passkey to sign (`sign_with: auth_entries`) |

Transactions prepared for a payee owner or a passkey wallet to sign (accept, destination, wallet limit) are limited to 20 a minute per person, and passkey-signed calls the relayer sends to 10 a minute per person. The relayer also pays at most `PASSKEY_RELAYER_DAILY_XLM_PER_USER` (default 10 XLM) in network fees for one person's calls per rolling 24 hours, counting each call's maximum fee before it is sent (`429 relayer_budget_exceeded`). Relayer sends are serialised across every copy of the API by a Postgres advisory lock, so two copies never use the same sequence number.

Dashboard calls send `Authorization: Bearer <Privy access token or Stellar sign-in token>`. Account, key and passkey wallet routes refuse API keys (`403 forbidden`). Passkey wallet routes are on only when the server has `PASSKEY_RELAYER_SECRET` (see `DEPLOY.md`).

## Receipts

`GET /v1/receipts/{id}` (and `GET /v1/x402/payouts/{id}/receipt` for agents) returns the payout's rate receipt: amounts, the executed rate, the CBN rate with its date and source, `gap_bps` with a plain sentence, the fee on its own line, the masked bank account and the bank reference. `on_chain` is the same receipt read live from the `payline_registry` contract:

```json
"on_chain": {
  "contract_id": "CBNM2GO7...",
  "payout_id": "1001",
  "call": "receipt(Payout(1001))",
  "checked_at": "2026-12-16T10:02:00Z",
  "state": "verified",
  "receipt": { "amount_ngn": "50000.00", "pay_usdc": "36.1516854", "fee_usdc": "0.1807585", "executed_rate": "1383.0613830", "reference_rate": "1397.0317000", "reference_date": "2026-12-14", "gap_bps": 100, "status": "paid", "bank_reference": "API-TRANSFER-...", "refund_tx": null, "ledger": 812345 },
  "mismatches": []
}
```

- `state` is `verified` when the naira amount, USDC paid, fee, both rates, the reference date, the gap and the anchor's quote id all equal the contract's; `mismatch` lists the fields that differ; `not_written` before the settler writes the receipt; `unavailable` when Stellar RPC cannot be read (the receipt itself is still returned).
- `payout_id` is the on-chain id: the muxed id of the payout's deposit address. Anyone can repeat the read by simulating `receipt(Payout(id))` on the contract, with no account and no key.
- The bank account is an HMAC on-chain, so it is not compared.

### Private receipts

`GET /v1/receipts/{id}/private-proof?rate_min=1300&rate_max=1400&max_gap_bps=150&max_fee_usdc=0.5&amount_ngn_min=40000&amount_ngn_max=60000&context=0x2a` returns a Groth16 `proof` and the `claim` it proves, in the contract's units, for the organization to hand to the payee. Anyone checks it with the contract's `verify_receipt_proof(proof, claim)`. `reference_date` defaults to the receipt's own; `context` (default 0) is chosen by whoever will check the proof. Errors: `invalid_claim`, `receipt_not_paid`, `receipt_not_committed` (the anchor commits paid payouts when `PROOF_SECRET` is set), `claim_not_provable` (the receipt is outside the bounds), `private_proofs_unavailable` (not set up on this server). Ten proofs a minute per organization. What stays private and how it works: `PRIVATE_RECEIPTS.md`.

## Idempotency, errors and limits

- `POST /v1/payouts` requires `reference`; the same key and reference always returns the same payout. `POST /v1/funding/cctp` is idempotent by its `reference` the same way, and `POST /v1/transactions/{id}/submit` and `POST /v1/funding/cctp/{id}/burn` by nature (the same envelope or burn again changes nothing).
- These POSTs honour an `Idempotency-Key` header (1 to 255 printable characters): `POST /v1/quotes`, `POST /v1/bank-accounts`, `POST /v1/payees`, `POST /v1/payees/{id}/accept` and `POST /v1/payroll-runs`. The first request with a key runs and its answer is kept for 24 hours, per organization and route; a repeat with the same body gets the same status and body without running again (header `idempotent-replayed: true`); the same key with a different body, or while the first is still running, answers `409 idempotency_conflict`. A request that failed keeps nothing, so it can be retried with the same key, and one that never answered (the API stopped mid-way) is run again by a repeat that comes two minutes or more after it started. `POST /v1/api-keys` and `POST /v1/webhook-endpoints` ignore the header: their answers carry a secret, which is never stored. Other POSTs ignore it too.
- Errors are `{ "code": "...", "message": "..." }` with these codes: `invalid_request` (400), `unauthorized` (401), `invalid_key` (401), `forbidden` (403), `not_found` (404), `quote_expired` (410), `reference_used` (409), `quote_used` (409), `identity_in_use` (409), `identity_conflict` (409), `idempotency_conflict` (409), `account_not_found` (422), `invalid_amount` (422, below the minimum or above the maximum; the message says which), `too_many_keys` (422), `too_many_endpoints` (422, at most 10 active webhook endpoints), `too_many_funding_intents` (422, at most 10 CCTP funding intents in progress per organization), `over_payment_limit` (422), `over_daily_limit` (422), `over_key_limit` (422, an API key's own daily limit), `payer_busy` (409, x402: this wallet has another payment settling), `over_wallet_limit` (422, a passkey wallet's daily spending limit), `rate_limited` (429), `relayer_budget_exceeded` (429, PayLine's relayer has paid this person's passkey-wallet network fees up to the daily budget), `upstream_error` (502), `bank_unavailable` (503), `anchor_unavailable` (503), `anchor_busy` (503, the anchor is limiting the API's requests for a moment; `Retry-After` says when to try again), `sign_in_unavailable` (503), `x402_unavailable` (503, the x402 facilitator cannot be reached yet; everything else still works).
- Payroll, funding and receipt codes: `destination_changed` (409, a payee changed their destination since the preview; preview again), `payee_not_ready` (422, an invite not accepted, or a payee removed), `treasury_short` (422, the treasury holds less USDC than the run needs), `bank_account_unknown` (422, register the bank account first), `transaction_expired` (410, the prepared transaction's time window passed; prepare it again), `transaction_mismatch` (422, the signed envelope or auth entries are not what PayLine prepared), `rate_check_failed` (503, the contract's oracle check could not pass: no fresh oracle rate, or a naira rate too far from it), `chain_unavailable` (503, Stellar RPC cannot be reached), `burn_already_linked` (409, CCTP: one burn per intent and one intent per burn), `invalid_claim` (400), `receipt_not_paid` (409), `receipt_not_committed` (409), `claim_not_provable` (422, the receipt is outside the bounds asked for) and `private_proofs_unavailable` (503) for private receipts. A prepared transaction that failed on-chain says why in its own `error_code`: `rejected`, `destination_changed`, `payee_not_ready`, `already_paid`, `treasury_short`, `over_wallet_limit`, `rate_check_failed` or `contract_error_<n>`.
- Testnet limits: ₦50,000 a payout and ₦100,000 per rolling 24 hours for x402 (each for the paying wallet, as the facilitator verified it, and the bank account). API keys can carry their own daily limits, set by the signed-in owner when the key is created or later (`PATCH /v1/api-keys/{id}`): naira and/or USDC of the payouts created with that key per rolling 24 hours, expired payouts excluded. They are checked in code, under a lock per key, before the anchor is asked for the payout (`422 over_key_limit`); a payout still being created holds its amount against the limits until it is recorded or fails (two minutes at most), so the lock is not held while the anchor answers.

## Webhooks

Events are written in the same database transaction as the change they report, in a strict order (`payout.settled` follows the on-chain receipt, so it is sent even if the payout moved on before we read it). Events: `payout.settled`, `payout.paid`, `payout.refunded`, `payout.expired`, `payout.needs_support`, `payroll_run.settled`.

Endpoints are created by a signed-in person in the dashboard (an API key cannot add one, so a leaked key cannot send events elsewhere). At most 10 per organization. An endpoint gets the events that happen after it was created, filtered by its `events` list (default: all). The URL must be `https`, on a public host, with no credentials or fragment; Payline refuses private, loopback and link-local addresses, checks the address again at every delivery, and never follows redirects.

Each delivery is a POST with this body:

```json
{ "id": "evt_...", "type": "payout.paid", "created_at": "2026-12-16T10:01:40Z", "sequence": 42, "network": "stellar:testnet", "data": { "payout": { "id": "po_...", "status": "paid", "...": "..." } } }
```

`data.payout` is the payout as it was when the event happened. `payroll_run.settled` is sent once per run, when every leg of a run that landed on Stellar has reached a final status (`paid`, `refunded`, `failed` or `expired`; a leg in `needs_support` waits for PayLine's operator to retry or refund it); it carries `data.payroll_run`, the run as `GET /v1/payroll-runs/{id}` shows it then. A run that never landed (unsigned, expired or failed on-chain) sends none. Headers: `Payline-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with the endpoint secret, `Payline-Event-Id` for de-duplication and `Payline-Event-Type`. Reject signatures older than 5 minutes, and compare in constant time.

Any 2xx within 10 seconds acknowledges. Anything else is retried with exponential backoff (30 seconds, doubling, at most an hour apart) for 24 hours, then marked `failed`. Events for one payout reach an endpoint in order: a later event waits until the earlier one is delivered or has failed for good.

## x402 for agents

`POST /v1/x402/payouts` with `{ amount_ngn, bank_code, account_number, reference, refund_to }`. No account and no key: the payment is the authorisation. `refund_to` is the agent's own G... wallet; refunds go there and it scopes `reference`.

1. The first call returns `402 Payment Required`. The `PAYMENT-REQUIRED` header (and the body) carry x402 v2 requirements: `scheme: exact`, `network: stellar:testnet`, `asset` the USDC contract, `amount` the quote's total in 7-decimal units, `payTo` the anchor account behind the payout's deposit address, `maxTimeoutSeconds: 120`, fees sponsored. The body adds the quote (the fee as its own line, `account_name` masked to first letters such as `A** O*****`, so an unpaid 402 is no free name lookup) and the payout.
2. The agent checks the full name first with `POST /v1/public/bank-accounts/resolve`, compares it with the masked one and the amount, signs the USDC transfer and repeats the same request with `PAYMENT-SIGNATURE` (`X-PAYMENT` is accepted for v1 clients).
3. Payline verifies through the facilitator, checks the limits, settles once, and answers `200` with the Payout, `x402.transaction` and a `PAYMENT-RESPONSE` header. The payout's `status` then advances as the anchor sees the deposit: `funded`, `settled` (on-chain receipt), `paying_bank`, `paid`.
4. The agent reads `GET /v1/x402/payouts/{id}` (public by id, x402 payouts only) until `paid`.

Repeating the request returns the same payout and never settles twice (`202` while a settlement is in flight). A facilitator that does not answer leaves `x402.state: unknown`; the payment still counts toward the limits and the anchor's watcher decides.

Limits are plain code, never a prompt: the per-payout cap and the bank account's 24-hour total before any quote exists; the paying wallet's and bank account's totals again, under locks, before settling. The paying wallet is the one the facilitator verified, not `refund_to`, which any caller can set to any wallet. A wallet settles one payment at a time (`payer_busy` otherwise; retry when it settles).

An unpaid 402 is cheap: its payout is read from the anchor once, after its deadline, unless a payment arms it first. `GET /v1/x402/payouts/{id}` asks the anchor at most every 5 seconds per payout; between those reads it answers from the last state stored.

## MCP server

`services/mcp`, a thin layer over the keyless routes above. It holds no wallet and signs nothing. Two ways to run it:

- **Streamable HTTP:** `pnpm mcp` serves `POST /mcp` (stateless JSON responses) and `GET /health` on `MCP_PORT` (default 8789). Hosted at `https://mcp.payline.r3ta.xyz/mcp` once deployed.
- **stdio**, for Claude Desktop and other local clients: `pnpm --silent --dir <repo> mcp:stdio`.

`PAYLINE_API_URL` points it at the API. Behind a proxy, `MCP_TRUST_PROXY` (`1` behind Railway's proxy) lets it forward the caller's address so the API's per-caller limits apply to each agent, not to the MCP server, when the API trusts the MCP server's address. When both sit behind a platform proxy, the API sees the MCP server's address and agents coming through it share one count (see `DEPLOY.md`).

| Tool | Moves money? |
|---|---|
| `list_banks` | No; optional `search` by name |
| `resolve_bank_account` | No; returns the account holder's name |
| `quote_naira_payout` | No; the account name and an indicative price, with the fee on its own line |
| `create_payout` | Without `payment_signature`: returns the firm quote, the payout and the x402 payment requirements. With the agent's signed `payment_signature`: Payline settles it. Money moves only when the agent's own wallet signs |
| `get_payout` | No |
| `get_receipt` | No; the rate receipt with the on-chain proof |

API errors come back as tool errors with the same `{ code, message }`. Limits are the x402 limits, enforced by the API in code.

## TypeScript SDK

`@payline/sdk` (`packages/sdk`): a typed client for the REST API and `verifyWebhook()`. Types are generated from [`openapi.yaml`](openapi.yaml), the source of truth for the API, and a test fails if they drift. Another test in `services/api` checks that every route the server registers is in `openapi.yaml` and the other way round, that the keyless routes are the ones marked `security: []`, and that error codes, statuses and webhook events match the code.

```ts
const payline = new Payline({ apiKey: "pl_test_..." });
const quote = await payline.quotes.create({ amount_ngn: "1500", bank_code: "058", account_number: "0554772814" });
const payout = await payline.payouts.create({ quote_id: quote.id, reference: "invoice-1042", refund_to: "G..." });
const event = await verifyWebhook({ secret, signature: req.headers["payline-signature"], body: rawBody });
```

Methods: `banks.list`, `bankAccounts.resolve`, `quotes.create` and `get`, `payouts.create`, `get`, `list`, `all` (every page) and `csv`, `receipts.get`. Errors throw `PaylineError` with `status` and the API's `code`. `raw` reaches every route in `openapi.yaml` with full types, including the session routes (payroll, webhook endpoints, API keys). `verifyWebhook()` uses Web Crypto, compares in constant time and refuses deliveries signed more than 5 minutes from now. The API's own webhook test checks real deliveries with it.
