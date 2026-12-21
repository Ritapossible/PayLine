# Payline as a Stellar anchor

> Live Stellar Testnet settlement · sandbox bank payout

Payline's anchor (`services/anchor`) speaks the standard Stellar anchor protocols, so any Stellar wallet can send USDC and have naira paid into a Nigerian bank account without using the Payline website. It is the same payout engine as the dashboard, the REST API, x402 and the MCP server. Every one of these routes ends in the same firm quote, the same deposit match and the same on-chain receipt.

Testnet only. The bank leg is the Nomba public sandbox.

## What is supported

| SEP | What it does here | Endpoints |
| --- | --- | --- |
| [SEP-1](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md) | `stellar.toml` lists every server below and the USDC currency | `GET /.well-known/stellar.toml` |
| [SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md) | Wallet sign-in. Every endpoint that touches money or personal data needs its token | `GET/POST /auth` |
| [SEP-12](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0012.md) | KYC and the bank account to pay. Bank details are checked with the bank (name check) before a customer is `ACCEPTED` | `GET/PUT /kyc/customer`, `DELETE /kyc/customer/:account` |
| [SEP-38](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0038.md) | Indicative prices and firm quotes, by naira wanted (`buy_amount`) or USDC sent (`sell_amount`) | `GET /sep38/info`, `/prices`, `/price`, `POST /sep38/quote`, `GET /sep38/quote/:id` |
| [SEP-6](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0006.md) | Withdraw USDC to a bank account, without a browser | `GET /sep6/info`, `/withdraw`, `/withdraw-exchange`, `/transaction`, `/transactions` |
| [SEP-24](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0024.md) | Withdraw through a short form hosted by the anchor | `GET /sep24/info`, `POST /sep24/transactions/withdraw/interactive`, `GET /sep24/transaction(s)` |
| [SEP-31](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0031.md) | Another anchor sends USDC for a named receiver, who gets naira | `GET /sep31/info`, `POST /sep31/transactions`, `GET /sep31/transactions/:id` |

Deposits (naira in, USDC out) are not offered: Payline only pays out.

## The rules every route shares

- **A firm quote comes first.** Each payout is tied to a SEP-38 quote that fixes the naira amount, the rate and the fee before any USDC moves. The quote also records the CBN reference rate and the gap to it.
- **Pay exactly, with the memo.** The anchor answers with its account and a numeric memo (`memo_type: id`). A payment that has the right memo, the exact amount and arrives before the deadline pays the bank. Anything else is returned to the sender.
- **The fee is its own line.** It shows as `fee` / `amount_fee` / `fee_details`, never inside the rate.
- **Private by default.** Bank account numbers are masked in every response (`******6789`). Another account's customers, quotes and transactions read as "not found".
- **One receipt on chain.** When the payment lands, the anchor writes the receipt to the `payline_registry` contract. `payline.receipt_tx` on the transaction points to it.

## Flows

### SEP-6, no browser

1. Sign in with SEP-10.
2. `PUT /kyc/customer` with `type=sep6-withdraw`, `first_name`, `last_name`, `bank_number` (the CBN bank code, for example `058`) and `bank_account_number` (10-digit NUBAN). The bank checks the account and the customer becomes `ACCEPTED`.
   The same SEP-9 fields can instead be sent on `GET /sep6/withdraw` itself (`dest` and `dest_extra` also work, for the account number and bank code). They go through the same store and bank check as `PUT /kyc/customer`; a request whose fields don't pass gets `403 non_interactive_customer_info_needed`.
3. One of:
   - `GET /sep6/withdraw?asset_code=USDC&type=bank_account&amount=40`. Payline fixes a quote for exactly 40 USDC, fee included, and the payment must match it.
   - `GET /sep6/withdraw?asset_code=USDC&type=bank_account` with no amount. The answer has a memo, `min_amount` / `max_amount` and a deadline (24 hours). Send any amount within the limits; the firm quote is made for exactly what arrives, at the rate of that moment, and shown on the transaction. A second payment, a late one, or one no quote can be made for (outside the limits, or the bank refuses) is returned.
   - A firm quote from `POST /sep38/quote` (`context=sep6`), then `GET /sep6/withdraw-exchange?...&quote_id=...&amount=<sell_amount>`, for a rate fixed before paying.
4. Send the USDC to `account_id` with memo id `memo`. Follow `GET /sep6/transaction?id=...`.

With no amount, the transaction is `pending_user_transfer_start` until the USDC arrives, `pending_anchor` while the quote is fixed and the receipt written, then follows the table below. Until then `amount_in`, `amount_out` and `amount_fee` are absent, because they are not known yet.

### SEP-24, hosted form

1. `POST /sep24/transactions/withdraw/interactive` with `asset_code=USDC`.
2. Open the returned `url`. The form asks for the bank and account number, shows the account name the bank returns and the USDC needed, and fixes the quote when the user confirms.
3. The transaction moves to `pending_user_transfer_start` with `withdraw_anchor_account`, `withdraw_memo` and `amount_in`. The wallet sends the payment.

The form link is single use and lasts 30 minutes. Only a hash of its token is stored. The pages are rendered on the server, run no scripts, and carry a strict Content-Security-Policy.

### SEP-31, anchor to anchor

1. The sending anchor signs in with SEP-10 and registers two customers: `sep31-sender` (names) and `sep31-receiver` (names and bank account).
2. It gets a firm quote with `context=sep31`.
3. `POST /sep31/transactions` with `amount`, `asset_code=USDC`, `quote_id`, `sender_id` and `receiver_id`. The response has `stellar_account_id` and `stellar_memo`.
4. It pays, then follows `GET /sep31/transactions/:id`.

## Access and limits

- **Browser wallets.** The SEP routes (`stellar.toml`, `/auth`, SEP-6, SEP-12, SEP-24, SEP-31 and SEP-38) answer CORS for any origin, so a wallet in a browser can call them directly. Tokens go in the `Authorization` header, never in cookies.
- **Payline's own routes.** `/payouts`, `/bank-accounts`, `/payroll` and the `payline_bank_code` / `payline_account_number` fields on `POST /sep38/quote` are for Payline's API only: the SEP-10 accounts listed in `ANCHOR_API_CLIENTS`. Anyone else gets `403 forbidden`. They are not open to browsers.
- **Rate limits.** Every route has a per-address limit (IPv6 counts per /64). Every request that makes the anchor ask the bank for an account holder's name (SEP-12 with bank details, SEP-6 withdraw with an amount or bank fields, SEP-6 withdraw-exchange, SEP-31 transactions, both steps of the SEP-24 form) also counts against a per-address and per-account limit, and each SEP-10 account may cause 50 such checks a day. Payline's API signs every call it makes (prices too) with its SEP-10 token, so it skips the per-address limits and the daily cap; its bank-calling requests count against one per-account limit of `ANCHOR_API_CLIENT_PER_MINUTE` (default 3,000 a minute), and the API caps its own keyless callers below that. Over a limit the answer is `429` with `Retry-After`. Behind a proxy, set `ANCHOR_TRUST_PROXY` so the real caller is counted.
- **Logs and retention.** Requests are logged by path only: SEP-6 queries (names, account numbers) and SEP-24 form tokens never reach the logs. Quotes, SEP-38 quotes and SEP transactions that never became a payout are deleted `ANCHOR_RETENTION_DAYS` (default 30) after they expired. SEP-12 customers stay until their owner deletes them. Customer data is not encrypted in the database beyond what the host's disk encryption provides.

## When something needs a person

The worker retries anything that looks like passing trouble (RPC, Horizon or the bank unreachable, a busy network) with a growing delay, for as long as it takes. Before it replaces a transaction that RPC no longer knows, it proves the first can no longer land and never did (the source account's sequence, or Horizon's full history); otherwise it waits. It stops a payout at `needs_support` (SEP status `error`) only for something a person must look at: a transaction that landed and failed, a contract refusal, a receipt that does not match its quote, or five refusals in a row. A stray deposit whose refund lands and fails (for example an account without a USDC trustline) stops at `refund_failed`. A Horizon record the watcher cannot record after three tries is quarantined so the payments behind it still move.

`GET /health` shows all of this: the worker's role (`leader` or `standby`), each stage's last success and error, the deposit cursor's age, and counts of payouts and legs retrying or needing support, refunds due or failed and quarantined deposits. On the worker's process it answers `503` once no stage has finished without an error for `ANCHOR_WORKER_STALE_SECONDS`. A host does not restart a running service for that, so the worker also watches itself from a timer: past the same time it logs and exits with code 1, and the host's restart policy (on failure) starts it again.

Once the cause is fixed:

```sh
pnpm -F @payline/anchor support:list                       # what waits for a person
pnpm -F @payline/anchor support:retry po_...               # back to the step it stopped in
pnpm -F @payline/anchor support:retry po_... --refund      # or refund the payer instead
pnpm -F @payline/anchor support:retry pl_...               # the same for a payroll leg
pnpm -F @payline/anchor support:retry <deposit operation>  # retry a failed stray refund
```

Only `DATABASE_URL` is needed; the running worker picks the change up on its next tick. A transaction that landed and failed for that step is retired so a new one can be built (a failed transaction can never land again). Refund a payout that stopped while paying the bank only after checking with the bank that no naira moved.

## Statuses

| Payout | SEP status |
| --- | --- |
| SEP-24 form not finished | `incomplete` (then `expired` if the link lapses) |
| Waiting for USDC | `pending_user_transfer_start` (SEP-31: `pending_sender`) |
| Funded, receipt being written | `pending_anchor` |
| Bank transfer sent | `pending_external` |
| Bank confirmed paid | `completed` |
| USDC returned | `refunded` |
| Quote ran out before payment | `expired` |
| Needs a person to look at it | `error` |

Each transaction also has a `payline` object with the masked bank account, the executed rate, the CBN reference rate and date, the gap in basis points, the receipt transaction and the funding deadline. A transaction can be found by `id`, by `stellar_transaction_id` (the funding payment) or by `external_transaction_id` (the bank's reference).

## Checked against Stellar's own test suite

[`@stellar/anchor-tests`](https://github.com/stellar/stellar-anchor-tests) 0.6.22, run against a local anchor:

- **SEP-1, 10, 12, 31 and 38: 60 of 60 pass.**
- **SEP-6 and SEP-24: all 33 withdrawal, info and lookup checks pass.** The 39 that fail are the deposit checks and the ones the suite chains onto them (for example "/transactions returns proper number of transactions when 'limit' is given" runs only after a deposit). Payline is a payout anchor: it takes USDC and pays naira, and has no naira collection rail, so `/info` says deposits are disabled. It does not pretend otherwise to please the suite.

To run it yourself, start the anchor and the database, then:

```sh
npx @stellar/anchor-tests@0.6.22 -h http://localhost:8787 -a USDC -s 1 10 12 38 31 -c sep-config.json
npx @stellar/anchor-tests@0.6.22 -h http://localhost:8787 -a USDC -s 6 24 -c sep-config.json
```

`sep-config.json` needs SEP-12 customers (a `sep31-sender` with names, and a `sep31-receiver` with names, `bank_number` and `bank_account_number`), the SEP-31 client names, a funded testnet secret for the sending anchor, and `"38": { "contexts": ["sep6", "sep31"] }`. For SEP-6, add `"6": { "deposit": { "transactionFields": {} }, "withdraw": { "types": { "bank_account": { "transactionFields": { "first_name": "…", "last_name": "…", "bank_number": "058", "bank_account_number": "<a NUBAN the sandbox resolves>" } } } } }`. Use a throwaway testnet key, never a Payline one.

The repo's own tests cover the same flows against Postgres: `pnpm --filter @payline/anchor test` (`test/sep.test.ts`).

## Live run on testnet

`pnpm smoke:sep` drives all three flows over real HTTP against a local anchor, the way a wallet would: a fresh Friendbot wallet signs in with SEP-10, registers with SEP-12, pays real testnet USDC, and waits for the bank transfer and its zkTLS proof (`docs/BANK_PROOF.md`). It writes what it saw to the `sep` section of `deploy/testnet.json`. The run on 21 Dec, on the redeployed registry:

| Flow | Paid | Naira | Payment | Receipt | Bank proof |
| --- | --- | --- | --- | --- | --- |
| SEP-6, no amount | 1.5 USDC | ₦2,065.98 | [900399a2…](https://stellar.expert/explorer/testnet/tx/900399a2e2135e3f2dcca03e03aa911965e8efd9f5a4163c7468c276f5e1c122) | [c135d538…](https://stellar.expert/explorer/testnet/tx/c135d5387f339e9755edffa3f5d95628c2cb00fd262661487492d6e18fc275be) | [c9191b01…](https://stellar.expert/explorer/testnet/tx/c9191b01934a40de004f5c51bd7f5767f0202d6e0b467406af2e54f8506e35a7) |
| SEP-24 form | 0.8712549 USDC | ₦1,200.00 | [fe42be17…](https://stellar.expert/explorer/testnet/tx/fe42be1792d8f52f32bd43770178d268d9cb2cca15feddbbe08b48ea4c0f01a3) | [1d624432…](https://stellar.expert/explorer/testnet/tx/1d6244324051490240c06e73f8626271f1cd56a26aa8e69b308905b6b74e7a9c) | [b58af767…](https://stellar.expert/explorer/testnet/tx/b58af7673e3d8d805b1cff09a8af1b135bf6941a60deaa6fd44835fdcf1ece97) |
| SEP-31 receive | 0.7986502 USDC | ₦1,100.00 | [af521aed…](https://stellar.expert/explorer/testnet/tx/af521aed0efc82f3f8de24259d46c4a29534017fcc44a6984c42df235e5fa800) | [84f68149…](https://stellar.expert/explorer/testnet/tx/84f68149b2909500a4f8c298714b6870ffc3d69872d0cdf5c2781ac151d4cb42) | [63b6441c…](https://stellar.expert/explorer/testnet/tx/63b6441c48e1dad37d934551ea16130eea52af35f6b28b91e8003fc5da24114b) |

Live Stellar Testnet settlement · sandbox bank payout. Each run uses three Reclaim proofs; the plan includes 25 a month.

## What it is not yet

- The bank leg is the Nomba sandbox. The public sandbox (no credentials) takes transfers but cannot report a final status, so there `completed` comes from the sandbox setting `SANDBOX_ASSUME_PAID_AFTER_SECONDS`, not from the bank. With Nomba sandbox account credentials (`NOMBA_CLIENT_ID`, `NOMBA_CLIENT_SECRET`, `NOMBA_ACCOUNT_ID`) the anchor reads each transfer's real status instead, and refuses to start if `SANDBOX_ASSUME_PAID_AFTER_SECONDS` is also set.
- Deposits (naira in, USDC out) are not offered: that needs a naira collection account, which the public sandbox does not provide.
- The KYC is a name check on the bank account, not identity verification. A mainnet anchor needs full KYC/AML and a licensed partner holding the naira (see `ROADMAP.md`).
