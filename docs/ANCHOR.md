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

`pnpm smoke:sep` drives all three flows over real HTTP against a local anchor, the way a wallet would: a fresh Friendbot wallet signs in with SEP-10, registers with SEP-12, pays real testnet USDC, and waits for the bank transfer and its zkTLS proof (`docs/BANK_PROOF.md`). It writes what it saw to the `sep` section of `deploy/testnet.json`. The run on 21 Dec:

| Flow | Paid | Naira | Payment | Receipt | Bank proof |
| --- | --- | --- | --- | --- | --- |
| SEP-6, no amount | 1.5 USDC | ₦2,063.46 | [6868fbed…](https://stellar.expert/explorer/testnet/tx/6868fbede3cb9b304796b82b613e10596c50dd1811735c65e8aec94a0f298c90) | [83df4420…](https://stellar.expert/explorer/testnet/tx/83df4420decc1873f2a2fc25535f0c143ab6dfa10f445db876c7dcb98a02c842) | [ffb66b58…](https://stellar.expert/explorer/testnet/tx/ffb66b58f803dc55699a255c2ab155368010ccdc94de0774b85a94c4d7d93c2b) |
| SEP-24 form | 0.8723180 USDC | ₦1,200.00 | [0f7b977c…](https://stellar.expert/explorer/testnet/tx/0f7b977c35b2511cfada86efc2a208425cbd8ad15240a7e8e924e40768427e37) | [72d733d7…](https://stellar.expert/explorer/testnet/tx/72d733d7c30a19d42e4a527d6865c4ecc5f5adc099f383ba38935f348f8f37f2) | [6c36461d…](https://stellar.expert/explorer/testnet/tx/6c36461dd392ddfab6309fcd696964c5a75af8f9fbc3c2e9e2058ce2a28a3b7d) |
| SEP-31 receive | 0.7996249 USDC | ₦1,100.00 | [90375d69…](https://stellar.expert/explorer/testnet/tx/90375d697adce48a1eee1a098475feab77a1847767e4dba92cc209148e48be45) | [a76bec96…](https://stellar.expert/explorer/testnet/tx/a76bec96b884212c0b4885cf7daf740052c75047236adaebf62f27c15aea54e4) | [175b6063…](https://stellar.expert/explorer/testnet/tx/175b6063ff14816b4eee449211b92725109f5b0cceca0143a8114b59b184bb2c) |

Live Stellar Testnet settlement · sandbox bank payout. Each run uses three Reclaim proofs; the plan includes 25 a month.

## What it is not yet

- The bank leg is the Nomba sandbox. It takes transfers but cannot report a final status without production credentials, so `completed` comes from the sandbox setting `SANDBOX_ASSUME_PAID_AFTER_SECONDS`, not from the bank.
- Deposits (naira in, USDC out) are not offered: that needs a naira collection account, which the public sandbox does not provide.
- The KYC is a name check on the bank account, not identity verification. A mainnet anchor needs full KYC/AML and a licensed partner holding the naira (see `ROADMAP.md`).
