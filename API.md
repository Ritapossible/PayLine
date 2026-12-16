# Payline platform API

One payout engine, four ways in. Each surface calls the same quote, settle, bank-payout and receipt code, so the rules and the receipts are the same whoever pays.

| Surface | For | Auth | Funding |
|---|---|---|---|
| Dashboard | Businesses and individuals | Sign in with Privy (email or Google) or a Stellar wallet (SEP-10); approve money with a passkey smart wallet | Their own treasury smart account |
| REST API + webhooks + TypeScript SDK | Developers | API key (`Authorization: Bearer pl_test_...`) | Their treasury (balance mode) or a per-payout deposit (deposit mode) |
| x402 endpoint | AI agents with no account | None; the payment is the auth | The agent's own USDC, paid inside the request |
| MCP server | AI assistants (Claude, ChatGPT and others) | None for quotes; payment over x402 | Same as x402 |

Base URL (testnet): `https://api.payline.dev/v1` (placeholder until deployed). Every response carries `"network": "stellar:testnet"`.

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
| `needs_support` | Something unexpected happened; do not pay again |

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

## Funding modes

- **Balance mode.** The business has a treasury smart account. Creating an API key adds an Ed25519 signer to that account, limited by an on-chain spending-limit policy that the owner approves with their passkey (for example 500 USDC a day). Payline's server signs payouts with that key; the contract-level policy, not our code, stops it at the limit. Revoking the key removes the signer.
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
| `POST /v1/payroll-runs` | `{ run_id, lines: [{ payee_id, gross_usdc }] }` to a preview with quotes |
| `POST /v1/payroll-runs/{id}/submit` | Signs and settles (balance mode) |
| `GET /v1/payroll-runs/{id}` | Run status with every payout |
| `GET /v1/payees`, `POST /v1/payees/invite` | Read payees, invite one (the payee accepts in the app) |
| `GET /v1/receipts/{id}` | Receipt with on-chain proof |
| `POST /v1/webhook-endpoints` | Register a webhook URL; returns its signing secret once |

Keys are self-serve in the dashboard (Settings, Developers). `pl_test_` keys only exist on testnet.

## Accounts and sign-in

| Method and path | What it does |
|---|---|
| `GET /v1/auth/methods` | Which sign-in methods this server has on (`privy`, `stellar`) |
| `GET /v1/auth/stellar?account=G...` | SEP-10 challenge to sign |
| `POST /v1/auth/stellar` | `{ transaction }` (signed challenge) to `{ token }`, valid 1 hour, single use per challenge |
| `GET /v1/me` | The signed-in user, their sign-in methods and organization |
| `POST /v1/me/sign-in-methods` | `{ token }` of the other method (Privy or Stellar) to link it |
| `PATCH /v1/organization` | `{ name }` |
| `GET /v1/api-keys`, `POST /v1/api-keys`, `DELETE /v1/api-keys/{id}` | List, create (`{ name }`, secret returned once), revoke |

Dashboard calls send `Authorization: Bearer <Privy access token or Stellar sign-in token>`. Account and key routes refuse API keys (`403 forbidden`).

## Idempotency, errors and limits

- `POST /v1/payouts` requires `reference`; the same key and reference always returns the same payout. Other POSTs accept an `Idempotency-Key` header.
- Errors are `{ "code": "...", "message": "..." }` with these codes: `invalid_request` (400), `unauthorized` (401), `invalid_key` (401), `forbidden` (403), `not_found` (404), `quote_expired` (410), `reference_used` (409), `quote_used` (409), `identity_in_use` (409), `identity_conflict` (409), `account_not_found` (422), `invalid_amount` (422, below the minimum or above the maximum; the message says which), `too_many_keys` (422), `over_payment_limit` (422), `over_daily_limit` (422), `payer_busy` (409, x402: this wallet has another payment settling), `insufficient_allowance` (422, balance mode), `rate_limited` (429), `upstream_error` (502), `bank_unavailable` (503), `anchor_unavailable` (503), `sign_in_unavailable` (503).
- Testnet limits: ₦50,000 a payout and ₦100,000 per rolling 24 hours for x402 (each for the paying wallet, the refund wallet and the bank account); per-key daily limits for API keys, set by the owner.

## Webhooks

Events are written in the same database transaction as the change they report, in a strict order (`payout.settled` follows the on-chain receipt, so it is sent even if the payout moved on before we read it). Events: `payout.settled`, `payout.paid`, `payout.refunded`, `payout.expired`, `payout.needs_support`, `payroll_run.settled`.

Each delivery is signed: `Payline-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with the endpoint secret, plus `Payline-Event-Id` for de-duplication. Reject signatures older than 5 minutes. Any 2xx acknowledges; failures retry with exponential backoff for 24 hours.

## x402 for agents

`POST /v1/x402/payouts` with `{ amount_ngn, bank_code, account_number, reference, refund_to }`. No account and no key: the payment is the authorisation. `refund_to` is the agent's own G... wallet; refunds go there and it scopes `reference`.

1. The first call returns `402 Payment Required`. The `PAYMENT-REQUIRED` header (and the body) carry x402 v2 requirements: `scheme: exact`, `network: stellar:testnet`, `asset` the USDC contract, `amount` the quote's total in 7-decimal units, `payTo` the anchor account behind the payout's deposit address, `maxTimeoutSeconds: 120`, fees sponsored. The body adds the quote (with `account_name` and the fee as its own line) and the payout.
2. The agent checks the name and the amount, signs the USDC transfer and repeats the same request with `PAYMENT-SIGNATURE` (`X-PAYMENT` is accepted for v1 clients).
3. Payline verifies through the facilitator, checks the limits, settles once, and answers `200` with the Payout, `x402.transaction` and a `PAYMENT-RESPONSE` header. The payout's `status` then advances as the anchor sees the deposit: `funded`, `settled` (on-chain receipt), `paying_bank`, `paid`.
4. The agent reads `GET /v1/x402/payouts/{id}` (public by id, x402 payouts only) until `paid`.

Repeating the request returns the same payout and never settles twice (`202` while a settlement is in flight). A facilitator that does not answer leaves `x402.state: unknown`; the payment still counts toward the limits and the anchor's watcher decides.

Limits are plain code, never a prompt: the per-payout cap and the refund wallet's and bank account's 24-hour totals before any quote exists; the paying wallet's, refund wallet's and bank account's totals again, under locks, before settling. A wallet settles one payment at a time (`payer_busy` otherwise; retry when it settles).

## MCP server

Hosted at `https://api.payline.dev/mcp` (streamable HTTP). Tools:

| Tool | Moves money? |
|---|---|
| `list_banks` | No |
| `resolve_bank_account` | No |
| `quote_naira_payout` | No; returns the quote and the account name |
| `create_payout` | Returns x402 payment requirements; money moves only when the agent's wallet pays them |
| `get_payout` | No |
| `get_receipt` | No |

The MCP server holds no wallet and signs nothing.

## TypeScript SDK

`@payline/sdk`: typed client for the REST API and a `verifyWebhook()` helper. Types come from the OpenAPI document (`openapi.yaml`), which is the source of truth for the API.
