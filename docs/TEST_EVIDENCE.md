# Test evidence

What has been tested, how, and what has not been run yet. Numbers are from a local run of the same steps CI runs, on the audit-fixes branch (21 December 2026). CI (`.github/workflows/ci.yml`) runs them on every push to `main` and every pull request.

## Automated tests

### TypeScript (CI job `typescript`, with Postgres 16)

`pnpm -F "./packages/**" build && pnpm typecheck && pnpm lint && pnpm test`

| Package | Test files | Tests | What they cover |
|---|---|---|---|
| `services/api` | 21 | 214 | Sign-in (SEP-10 and Privy), API keys and their daily-limit holds, Idempotency-Key (with takeover of a request that died), quotes, payouts (stale anchor reads ignored by `updated_at`), payroll preview and submit, x402 caps and holds, CCTP funding path with mocked attestations, passkey wallets (creation, assertion checks, passkey-signed entries, limit change), webhooks (signing, ordering, retries, SSRF guard), receipts read-back and the public receipt cache, rate limits (the keyless x402 cap, the anchor's 429 as `anchor_busy`), worker lock checks and watchdog, refusing an older registry, `openapi.yaml` against the routes |
| `services/anchor` | 19 | 168 | HTTP routes (SEP-10, SEP-38), pricing, chain reads, Horizon deposit records, payroll leg checks, private-receipt commits, sandbox bank outcomes, the worker's watchdog, refusing an older registry, config |
| `packages/shared` | 5 | 30 | 7-decimal money math, splits, rate and gap, CBN rate parsing, bank codes, ids |
| `packages/chains` | 1 | 27 | CCTP V2 message decoding, field checks, hook data layout |
| `packages/bank-rail` | 2 | 30 | Nomba adapter, final status only from the provider |
| `apps/web` | 17 | 88 | Signed fetch, Privy config, stored session, reload-to-top, the live `/demo` step, passkey signing with a software passkey |
| `services/mcp` | 2 | 12 | The six MCP tools over the API's keyless routes |
| `packages/zk` | 2 | 12 | Private-receipt witness and Groth16 proofs |
| `packages/sdk` | 3 | 9 | Typed client and `verifyWebhook()` |
| `packages/db` | 1 | 7 | Migrations and pool per schema |
| `packages/stellar` | 4 | 28 | Contract ScVal encoders for the registry; passkey treasury helpers (rule ids, digests, passkey signature data, low-S) |
| **Total** | **77** | **625** | All passed, none skipped |

### Rust contracts (CI job `contracts`)

`cargo fmt --all -- --check && cargo clippy --all-targets -- -D warnings && cargo test`

| Crate | Tests | What they cover |
|---|---|---|
| `payline_registry` | 54 (plus 1 ignored wasm budget test) | Owner-only destinations, refused redirects (admin, treasury, agent key), `run_payroll` legs and receipts, `DestinationChanged`, duplicate runs, payees and payouts, bounds and checked math, append-only receipt outcomes, receipt tree and Groth16 verification |
| `payline_bank_proof` | 12 | The zkTLS claim rebuilt from the receipt, attestor signatures, refused failed transfers and refunded receipts, a pending proof replaced once by a final one |
| `payline_rate_feed` | 5 | Publisher-only prices with strictly increasing timestamps, future prices refused |
| `payroll_bench` | 2 | The benchmark contract used to size `run_payroll` |

### Passkey treasury account (CI job `treasury-account`)

Same commands, in `contracts/treasury_account` (its own workspace, on OpenZeppelin `stellar-accounts` 0.8.0).

| Crate | Tests | What they cover |
|---|---|---|
| `payline_treasury_account` | 25 | The three rules, passkey and API-key signers, the spending limit and its refusals, limit changes by the owner only, refused calls outside the rules, adding and removing API keys |

Formatting and clippy with `-D warnings` pass.

## Live runs on Stellar testnet

Each of these ran against testnet and the Nomba sandbox. Transaction links are in the README, "Contract and transactions", and the ids are saved in [`deploy/testnet.json`](../deploy/testnet.json).

| Command | What it proved |
|---|---|
| `pnpm setup:testnet` | Treasury, anchor, settler and demo agent accounts created, funded and given testnet USDC |
| `pnpm smoke:registry` | A payroll run straight on the contract, with the live CBN rate on the receipt |
| `pnpm smoke:bank` | Nomba sandbox: banks, name lookup, a transfer and a refused transfer |
| `pnpm smoke:anchor` | Deposit to a muxed address, on-chain receipt, bank transfer, and refund after a refused transfer |
| `pnpm smoke:api` | Stellar sign-in, then create, use and revoke an API key |
| `pnpm smoke:payouts` | A payout through the REST API with a key: quote, deposit, receipt, bank transfer, refund |
| `pnpm demo:agent` | An outside agent paying a bank account over x402, settled by the configured facilitator (x402.org by default, PayLine's own with `X402_FACILITATOR_SECRET`) |
| `pnpm bench:limit` | 66 payees fit one `run_payroll` call; production calls are capped at 50 |

## Not yet run live

These are built and covered by the automated tests above, but have not run end to end on testnet:

| Item | Why not yet | How to run it |
|---|---|---|
| Payroll through the API (`pnpm smoke:payroll`) and the demo team (`pnpm seed:demo`) | Needs the contract redeployed with the review fixes, and the anchor and API running | `README.md`, "How to run" |
| Contract review fixes (treasury balance check, bounds) | In the code and tests; the deployed contract predates them | Redeploy, then set the new `PAYLINE_CONTRACT_ID` (`DEPLOY.md`) |
| CCTP inbound funding (`smoke:funding`) | Needs `CCTP_RELAYER_SECRET` and a throwaway EVM test wallet | `ARCHITECTURE.md`, "Treasury funding over CCTP" |
| Private receipts on testnet | Needs the contract redeployed and `PROOF_SECRET` set | `PRIVATE_RECEIPTS.md` |
| Passkey wallet on testnet (`smoke:treasury-account`) and in a real browser | Needs `pnpm deploy:treasury-kit`, the passkey relayer and a hosted API; the build sandbox can't reach Soroban RPC or run a browser passkey | [`TREASURY_ACCOUNT.md`](TREASURY_ACCOUNT.md), `DEPLOY.md` |
| Hosted API, anchor and MCP server | Not hosted yet; the web app on Vercel shows sample data until then | `DEPLOY.md` |

## Not tested

- Load and concurrency beyond the advisory-lock tests in `services/api`.
- Browser end-to-end tests of the web app.
- Any external security review. See [`SECURITY.md`](../SECURITY.md) and [`THREAT_MODEL.md`](THREAT_MODEL.md).
