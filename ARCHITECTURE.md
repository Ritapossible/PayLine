# Payline architecture

One payout engine with four ways in: dashboard, REST API (with webhooks and SDK), x402 and MCP. The API contract is in [`API.md`](API.md).

One contract call pays everyone and writes the receipts. Three clients talk to three services; money and receipts settle on Stellar testnet, and the naira side runs in sandbox.

```
 Employer dashboard        Payee app                 Third-party AI agent
 funds treasury,           passkey wallet,           pays a bank over HTTP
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
| Web app | `apps/web` | Employer dashboard, payee app, public receipt pages |
| Payout API | `services/api` | Sign-in (Privy email/Google or Stellar SEP-10, one account), organizations, API keys, banks and name checks, quotes and payouts through the anchor (SEP-10 + SEP-38 client), status sync, event outbox; next: webhooks, x402 endpoint, MCP server |
| Payroll engine | `services/engine` | Split, quote, reference rate, preview, build the `run_payroll` call |
| SDK | `packages/sdk` | Typed client from `openapi.yaml`, `verifyWebhook()` |
| Sandbox anchor | `services/anchor` | SEP-10 auth, SEP-38 quotes, payouts with muxed deposit addresses, Horizon deposit watcher, settler (receipt, bank payout, refunds) |
| Stellar helpers | `packages/stellar` | Testnet network, Soroban invoke/read, contract ScVal encoders, SEP-10, `deploy/testnet.json` |
| Bank rail | `packages/bank-rail` | `BankRail` interface and the Nomba sandbox adapter; final transfer status only from the provider |
| Shared | `packages/shared` | Types, 7-decimal money helpers, rate and gap math, sortable ids |
| Database | `packages/db` | Postgres pool per schema (anchor `public`, API `api`), migrations, bigint columns |
| Scripts | `scripts` | Deploy contract, seed demo accounts, agent demo script |

## Contract: `payline_registry`

Deployed on testnet: [`CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP`](https://stellar.expert/explorer/testnet/contract/CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP). Source: `contracts/payline_registry`. No upgrade function, and no function changes the config after the constructor.

### Stored data
- `Config { admin, treasury, token, anchor, settler, fee_to, fee_bps }`, set once in the constructor.
- `Payee { id, owner, kind: Human | Agent, agent: Option<Address>, accepted, active }`.
- `Destination { naira_bps, usdc_wallet, bank_ref: BytesN<32> }` under its own key per payee. `bank_ref` is an **HMAC-SHA256** of the bank code and account number under a server-held key (`BANK_REF_SECRET`); a plain hash of a 10-digit NUBAN could be reversed by brute force.
- `Receipt { source: Payroll(run_id, payee_id) | Payout(payout_id), usdc_wallet, bank_ref, gross_usdc, usdc_leg, naira_leg_usdc, ngn_out, executed_rate, reference_rate, reference_date, gap_bps, fee_usdc, quote_id, status: Settled | Paid | Refunded, bank_reference, refund_tx, ledger }`.

### Functions

| Function | Signed by | What it does |
|---|---|---|
| constructor `(admin, treasury, token, anchor, settler, fee_to, fee_bps)` | Deployer | Fixed config |
| `invite_payee(owner, kind, agent)` | Admin | Creates an inactive payee; an agent payee must name an agent address other than its owner |
| `accept_invite(payee_id, destination)` | Owner only | Sets the first destination and activates the payee, so nobody is added against their will |
| `set_destination(payee_id, destination)` | Owner only | Changes the split or accounts; the admin, the treasury and an agent's own key are refused |
| `remove_payee(payee_id)` | Admin | Stops future pay; cannot redirect it |
| `run_payroll(run_id, chunk, legs, reference_rate, reference_date)` | Treasury | Pays up to 50 legs and writes every receipt in one call; one `RunSettled` event |
| `record_payout(record)` | Settler | Receipt for a single payout after its USDC settled |
| `mark_bank_paid(source, bank_reference)` | Settler | `Settled` to `Paid`, once |
| `mark_refunded(source, refund_tx)` | Settler | `Settled` to `Refunded`, once |
| `config`, `payee`, `destination`, `receipt`, `run` | Anyone | Reads |

### Rules enforced in code
- Destinations change only with the owner's signature (`require_auth`).
- Each payroll leg carries the `naira_bps` and `bank_ref` the employer previewed. If the owner changed either since, the call fails with `DestinationChanged` and the engine re-previews. Nobody is paid on stale terms.
- The contract recomputes the split, fee, executed rate and gap itself; the engine's numbers are not trusted.
- A naira share needs a quote id and a positive naira amount (`MissingQuote`).
- A run chunk runs once (`RunExists`); a payee is paid once per run (`DuplicatePayee`); a payout id is recorded once (`PayoutExists`).
- Receipts are append-only: amounts and rates never change; the bank outcome is set once.
- Persistent entries are extended to the maximum TTL on every write.
- USDC amounts use 7 decimals (`i128`); math mirrors `packages/shared` and is tested against the same vectors.

## Payroll run

1. **Read** active payees and their destinations from the contract.
2. **Split** each gross amount into a naira leg and a USDC leg using `naira_bps`. Integer math only; rounding dust goes to the USDC leg.
3. **Quote** one firm SEP-38 quote per naira leg (`sell_asset` USDC, `buy_asset` NGN, exact `buy_amount`). Keep each `quote_id` and expiry.
4. **Reference** the day's CBN rate and compute `gap_bps` per leg.
5. **Preview** every leg, the total USDC, the fee and the gaps, with the time left on each quote. Refuse if any quote expires within 60 seconds or the treasury is short.
6. **Sign** one `run_payroll` call with a passkey. Inside it, the contract pulls the total from the treasury, pays USDC legs to wallets, pays naira legs' USDC to the anchor with the quote id, and writes one receipt per payee.
7. **Settle off-chain.** The anchor sees each deposit, pays the bank, and calls `mark_bank_paid`. The payslip moves from "Settled on Stellar" to "Paid to bank".
8. **Fail safe.** A failed bank payout returns the USDC to the payee's own wallet, never to the employer.

## Single payouts (API, dashboard, x402)

1. **Quote:** resolve the account name, get a firm SEP-38 quote, compute the CBN gap and the fee.
2. **Fund:** deposit mode gives the payout its own muxed address on the anchor account (`M...`, the anchor's key plus the payout's 64-bit id), so Stellar itself ties the deposit to the payout. Balance mode signs a transfer from the treasury with the API key's limited signer. x402 settles the agent's payment through the facilitator.
3. **Settle:** the anchor's Horizon stream sees the USDC, the settler writes the receipt with `record_payout`, and the payout moves to `settled`.
4. **Pay the bank:** the bank rail transfers the naira, `mark_bank_paid` adds the reference, the payout moves to `paid` and the webhook fires.
5. **Fail safe:** a deposit after the deadline or a failed bank transfer is refunded to `refund_to`.

## Agent payout over x402

1. `POST /v1/payouts` with `{ bank_code, account_number, amount_ngn, reference }`, no payment.
2. The gateway resolves the account name, gets a firm quote and answers `402 Payment Required` with the USDC amount, pay-to address, quote id, expiry and account name.
3. The agent (or its owner's policy code) checks the name and amount, signs a USDC payment on Stellar and retries with `X-PAYMENT`.
4. The facilitator verifies and settles on testnet. Only then does the anchor pay the bank.
5. The gateway answers `200` with the transaction hash and a receipt link.

Caps per agent wallet (₦50,000 a payment, ₦100,000 a day in sandbox) and the idempotency `reference` are checked in the gateway.

## Rate receipt

```
gap_bps = (reference_rate - executed_rate) / reference_rate * 10000
```

Naira per US dollar. A positive gap means the payee got fewer naira than the CBN rate. The fee is a separate line, never inside the rate. The engine stores the CBN rate, its date, the source URL and a hash of the fetched page, so anyone can re-fetch the page for that date and compare.
