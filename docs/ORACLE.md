# The rate guard and proof of reserves

> Live Stellar Testnet settlement · sandbox bank payout

Two checks that make Payline's naira side less a matter of trusting our servers:

1. **The rate guard.** Every naira receipt the contract writes is checked against a market price read on chain from two SEP-40 oracle feeds. A quote too far from that price is refused by the contract, not only by our code.
2. **Proof of reserves.** The contract keeps its own count of what the anchor still owes on naira legs, and compares it with the USDC the anchor holds. Anyone can read both, with no key.

Both are live on testnet in `payline_registry` [`CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6`](https://stellar.expert/explorer/testnet/contract/CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6), redeployed 21 Dec 2026 with the audit fixes. The live check is on [payline.r3ta.xyz/judge](https://payline.r3ta.xyz/judge#reserves).

## The rate guard

### Where the price comes from

The guard needs naira per USDC. No public Stellar oracle carries the naira on testnet, so the contract reads two feeds and divides:

| Feed | Contract | Asset | What it says | Who publishes |
|---|---|---|---|---|
| USDC in US dollars | Reflector testnet CEX feed [`CCYOZJCO…RN63`](https://stellar.expert/explorer/testnet/contract/CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63) | `Other(USDC)` | US dollars per USDC, 14 decimals, every 5 minutes | Reflector's own nodes |
| The naira in US dollars | `payline_rate_feed` [`CA2YX6FL…5OJ2`](https://stellar.expert/explorer/testnet/contract/CA2YX6FL5WLLXL7J2YOAYEZGX6KFMAEBY3EQ3EGQO72QWIAFBQJY5OJ2) | `Other(NGN)` | US dollars per naira, 14 decimals | Payline's rate-feed key, in its own service: the average of CoinGecko's and Coinbase's market price, only when they agree |

Both answer the SEP-40 `lastprice(asset)` call with a price against a US dollar base, so the registry reads them through one client and could point at any other SEP-40 feed.

```
oracle rate (naira per USDC, 7 decimals) = USDC in USD ÷ naira in USD
```

`math::cross_rate` does this with checked integer math, cancelling the common powers of ten first so nothing overflows. On 21 Dec it read **1392.09** naira per USDC, against the CBN central rate of 1396.49 for 18 Dec.

### What the contract checks

On every naira leg of `run_payroll`, and on every `record_payout`:

| Check | Limit | Error |
|---|---|---|
| Both feeds answer | — | `OracleUnavailable` (#24) |
| The naira price is fresh | 3,600 s (six missed ten-minute publishes) | `OracleStale` (#25) |
| The USDC price is fresh | 1,800 s (six missed Reflector rounds) | `OracleStale` (#25) |
| No price is dated more than 300 s after the ledger | 300 s of clock skew | `OracleFromFuture` (#28) |
| The CBN reference rate is near the market | 500 bps either way (the 21 Dec deployment and new ones) | `ReferenceOffOracle` (#26) |
| The executed rate, spread included, is near the market | 500 bps either way on the 21 Dec deployment; 700 bps for new deployments | `RateOffOracle` (#27) |

The oracle is read once per call, on the first naira leg; each leg's executed rate is then checked against it. Every naira receipt stores the oracle rate it was checked against (`oracle_rate`), next to the executed rate, the CBN rate and the gap. USDC-only legs never touch the oracle, so a stale feed pauses naira payouts but never USDC pay.

The limits are set once in the constructor (`RateGuard`) and cannot be changed: the registry has no upgrade function and no setter. The constructor refuses a guard that reads the same feed and asset twice, a zero age, or a band over 2,000 bps (20%). `pnpm deploy:registry` uses 500 bps for the reference drift and 700 bps for the executed gap (the drift plus the anchor's 1% spread, with room to spare); `GUARD_MAX_REFERENCE_DRIFT_BPS` and `GUARD_MAX_EXECUTED_GAP_BPS` override them for a deployment. The drift is not tighter because the CBN's official rate and CoinGecko's market naira price are often more than 2% apart, and a tighter band would refuse ordinary payroll. The registry deployed on 21 Dec 2026 has 500 bps on both, until it is redeployed.

A price dated a little after the ledger (up to 300 s, for clock differences) counts as fresh. One dated further ahead is refused (`OracleFromFuture`); before, a future timestamp counted as zero age, so a feed that wrote one would stay "fresh" long past its `max_age`. PayLine's own feed refuses future timestamps when they are published; Reflector is a third party, so the registry checks too.

### Where else it is checked

The contract is the authority. Two other places check early so that a payer is never asked for money the contract would refuse:

- **The anchor, at quote time** (`services/anchor/src/oracle-check.ts`). It reads `oracle_rate()` (cached for a minute; failures are not cached) and refuses a quote whose CBN or executed rate is within 50 bps of either band edge, so a price that moves a little between the quote and the receipt still passes on chain. Quotes store the oracle rate they were checked against. A refused quote answers `503` with `oracle_unavailable` or `rate_off_oracle`.
- **The settler.** If the contract still refuses `record_payout` with an oracle error, the payout is refunded in full to the payer, with the contract error in its failure reason.

The API reports both as `rate_check_failed` (`503`).

### Publishing the naira price

The feed service (`services/feed`, compose service `feed`) publishes it. Since 22 Dec it runs apart from the anchor: its own process, container, env file and key. The anchor no longer publishes and, in production, refuses to start if `RATE_FEED_SECRET` is in its env, so a break-in on the anchor alone cannot write the price its quotes are checked against.

Every `RATE_FEED_INTERVAL_MS` (thirty minutes by default; the registry deployed by this repo accepts a naira price up to two hours old) the service reads USDC's price in NGN and USD from two independent sources, CoinGecko and Coinbase, checks each is in a sane range, and compares them. If they are more than `RATE_FEED_MAX_SOURCE_GAP_BPS` apart (150 bps, 1.5%, by default) or either fails, nothing is published that round. Otherwise it publishes their average, in US dollars per naira, timed by CoinGecko's own timestamp, and only if that is newer than the last one sent (Coinbase gives no timestamp). So neither source alone sets the price. Failures are logged and retried next round; nothing in the payout path waits on it. On 22 Dec the two were 7 bps apart (CoinGecko ₦1,397.74, Coinbase ₦1,398.77 per USDC).

At start the service reads the registry (`PAYLINE_CONTRACT_ID`) and refuses to run if the registry does not read this feed, or if the publisher key is the registry's anchor, settler or admin.

The feed contract keeps the last 48 prices per asset, refuses a price of zero or less, and refuses a timestamp in the future or not newer than the last one. Only the publisher key can publish. It holds XLM only.

### What this does and does not prove

- **It does** stop a quote that is more than the executed band (7% on new deployments, 5% on the 21 Dec one), or a CBN reference more than the drift band, from a market price from ever reaching a receipt, and it puts the market price on every receipt.
- **The naira feed is still published by PayLine.** Its price comes from two outside sources that must agree, and the key runs in its own service, apart from the anchor and its quote engine. A break-in on the anchor alone can no longer publish a matching bad price, and one bad or manipulated source is refused rather than published. But the key is still ours: whoever controls the feed service and the anchor together (on the hosted demo they share one VPS) could publish a bad price and a matching bad quote, and short payees by up to the executed band on every leg. The guards it still has: the USDC leg comes from Reflector, which we do not control, and every published price stays on chain for anyone to compare with CoinGecko's and Coinbase's history. On mainnet the naira feed should be an independent oracle (Reflector's FX feed if it adds NGN, or a multi-publisher feed with a median), which the registry can read without code changes. **An independent naira feed is required before mainnet**; until then, run the feed service on a different host from the anchor.
- **The bands are still wide.** 7% (executed) and 5% (reference) leave room for the sandbox's 1% spread, the CBN's official rate sitting apart from the market price, and the CBN rate lagging the market by a day or more. A licensed partner with its own market feed would narrow them.

## Proof of reserves

### What the contract counts

The registry keeps one `Owed { usdc, kobo, open }` total:

| Event | Change |
|---|---|
| `run_payroll` writes naira legs | adds their USDC and naira |
| `record_payout` writes a payout receipt | adds its USDC and naira |
| `mark_bank_paid` | removes that receipt |
| `mark_refunded` | removes that receipt |

Only the contract's own functions move it, in the same transaction as the receipt, so the anchor cannot report a smaller debt than the receipts show.

`reserves()` returns:

```
{ anchor, held_usdc, owed_usdc, owed_kobo, open_receipts, covered }
```

`held_usdc` is the anchor account's balance of the registry's USDC token, read on chain in the same call, and `covered` is `held_usdc >= owed_usdc`.

### Reading it

- **On chain:** simulate `reserves()` on the contract; no key or fee is needed.
- **The API:** `GET /v1/reserves`, keyless, returns the same figures in decimal plus the current oracle rate, or why it is unavailable (`openapi.yaml`).
- **The judge page:** "Read it now" under Proof of reserves, through Soroban RPC from the browser's server route.

On 21 Dec, after the live runs, it read one open receipt owing 1.0849726 USDC (₦1,500.00) against 1,026.81 USDC held.

### What this does and does not prove

- **It does** show, from chain data alone, that the anchor account's *whole* USDC balance is at least the USDC it took in for naira legs not yet marked paid or refunded.
- **It does not** show that this USDC is set aside for those legs: `held_usdc` is the anchor's entire balance, which also holds its fees, float and anything else. So `covered` is a weak floor, not segregated reserves, despite the name; `/judge` says "the anchor's balance is at least what it owes (not ring-fenced)" rather than "covered".
- **"Paid" is the settler's word by default.** A leg stops being owed when the settler key calls `mark_bank_paid` or `mark_refunded`; a compromised settler could mark legs paid and shrink `owed_usdc`. If the registry admin has called `set_bank_proof`, `mark_bank_paid` needs a final zkTLS bank proof first ([BANK_PROOF.md](BANK_PROOF.md)); that is off by default, and Nomba's sandbox never reports a final status.
- **It does not** prove the naira side: that the anchor's bank partner holds naira to pay with, or which account a leg was paid to.

## Running it yourself

```bash
pnpm setup:testnet          # adds the rate-feed key, funded with XLM
cd contracts && stellar contract build --package payline-rate-feed && stellar contract build --package payline-registry && cd ..
pnpm deploy:registry        # deploys the feed (once), publishes a price, deploys the registry with the guard
pnpm smoke:anchor           # a payout checked against the oracle, then reserves follow it
```

Tests: `contracts/payline_registry/src/test_oracle.rs` (the guard, stale, future-dated and failing feeds, both bands either way, the 2,000 bps ceiling, reserves through payment, refund and a shortfall), `contracts/payline_rate_feed/src/test.rs`, `services/anchor/test/oracle.test.ts`, `services/api/test/reserves.test.ts` and `apps/web/src/lib/judge/reserves.test.ts`.
