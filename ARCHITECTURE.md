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
   Paystack test mode   <---- pays naira ----   Sandbox anchor
   name check, transfers                        SEP-10, SEP-38, payout watcher,
                                                reports bank refs to the contract
```

The employer and agents never touch bank rails directly. USDC settles on-chain first; only then does the sandbox anchor pay the bank and report the reference back to the contract.

## Components

| Component | Path | Job |
|---|---|---|
| Contract | `contracts/payline_registry` | Payees, owner-only destinations, the payroll run, append-only receipts |
| Web app | `apps/web` | Employer dashboard, payee app, public receipt pages |
| Payout API | `services/api` | REST API, API keys, idempotency, payout state machine, webhooks, x402 endpoint, MCP server |
| Payroll engine | `services/engine` | Split, quote, reference rate, preview, build the `run_payroll` call |
| SDK | `packages/sdk` | Typed client from `openapi.yaml`, `verifyWebhook()` |
| Sandbox anchor | `services/anchor` | SEP-10, SEP-38 quotes, payout watcher, bank payouts, refunds |
| Shared | `packages/shared` | Types, 7-decimal money helpers, rate and gap math |
| Scripts | `scripts` | Deploy contract, seed demo accounts, agent demo script |

## Contract: `payline_registry`

### Stored data
- `Employer { admin: Address, treasury: Address, fee_bps: u32 }`
- `Payee { id, owner: Address, kind: Human | Agent, naira_bps: u32, usdc_wallet: Address, bank_ref: BytesN<32>, active: bool }`
  - `naira_bps` is the naira share in basis points (7000 = 70%). The USDC share is 10000 minus that.
  - `bank_ref` is a hash of the bank code and account number. The account number is never on-chain.
- `Receipt { run_id, payee_id, usdc_in: i128, ngn_out: i128, executed_rate, reference_rate, reference_date, gap_bps: i32, fee: i128, bank_ref_no: Option }`

### Functions

| Function | Signed by | What it does |
|---|---|---|
| `init(admin, treasury, fee_bps)` | Admin | Sets up the employer |
| `add_payee(owner, kind)` | Admin + owner | Admin invites, owner accepts, so nobody is added against their will |
| `set_destination(payee_id, naira_bps, usdc_wallet, bank_ref)` | Owner only | Changes the split or accounts; an admin call is refused |
| `remove_payee(payee_id)` | Admin | Stops future pay; cannot redirect it |
| `run_payroll(run_id, legs, quotes, reference_rate)` | Admin | Pays every leg from the treasury and writes every receipt in one call; refuses a repeated run id |
| `record_payout(payout_id, receipt)` | Payline settler | Writes the receipt for a single payout after its deposit settles; refuses a repeated payout id |
| `mark_bank_paid(run_id, payee_id, bank_ref_no)` | Payline settler | Adds the bank payout reference to a receipt; cannot change amounts or rates |
| `get_payee`, `get_receipt` | Anyone | Read-only, for payslip and audit pages |

### Rules enforced in code
- `set_destination` calls `owner.require_auth()`. There is no admin function that changes a destination.
- Splits must add up to exactly 10000 bps.
- A destination change during an open run applies only from the next run.
- Receipts are append-only.
- USDC amounts use 7 decimals (`i128`).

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
