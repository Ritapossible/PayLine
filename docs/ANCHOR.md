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
3. Either:
   - `GET /sep6/withdraw?asset_code=USDC&type=bank_account&amount=40`. Payline fixes a quote for exactly 40 USDC, fee included.
   - Or get a firm quote from `POST /sep38/quote` (`context=sep6`), then `GET /sep6/withdraw-exchange?...&quote_id=...&amount=<sell_amount>`.
4. Send the exact amount to `account_id` with memo id `memo`. Follow `GET /sep6/transaction?id=...`.

`amount` is required on `/sep6/withdraw`. SEP-6 lets a wallet leave it out, but Payline only accepts funds against a firm quote with an exact amount, so it cannot open a withdrawal without one.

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
- **SEP-6 and SEP-24:** every withdrawal and lookup check passes, except where the suite expects something Payline refuses on purpose:
  - deposits, which Payline does not offer
  - a SEP-6 withdrawal with no `amount` (see above)
  - checks that build on those two

To run it yourself, start the anchor and the database, then:

```sh
npx @stellar/anchor-tests@0.6.22 -h http://localhost:8787 -a USDC -s 1 10 12 38 31 -c sep-config.json
```

`sep-config.json` needs SEP-12 customers (a `sep31-sender` with names, and a `sep31-receiver` with names, `bank_number` and `bank_account_number`), the SEP-31 client names, a funded testnet secret for the sending anchor, and `"38": { "contexts": ["sep6", "sep31"] }`. Use a throwaway testnet key, never a Payline one.

The repo's own tests cover the same flows against Postgres: `pnpm --filter @payline/anchor test` (`test/sep.test.ts`).

## What it is not yet

- The bank leg is the Nomba sandbox. It takes transfers but cannot report a final status without production credentials, so `completed` comes from the sandbox setting `SANDBOX_ASSUME_PAID_AFTER_SECONDS`, not from the bank.
- The KYC is a name check on the bank account, not identity verification. A mainnet anchor needs full KYC/AML and a licensed partner holding the naira (see `ROADMAP.md`).
