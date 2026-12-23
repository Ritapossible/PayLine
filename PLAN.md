# Payline build plan

Solo build for Stellar Hacks: Full Orbit. One payout engine with four ways in: the dashboard (businesses and individuals), a REST API with webhooks and an SDK (developers), x402 and MCP (AI agents). We submit on 28 December (deadline 29 December 2026, 20:00 UTC). The API contract is in [`API.md`](API.md).

## What we're building (MoSCoW)

| Feature | Surface | Priority | Notes |
|---|---|---|---|
| `payline_registry` contract: payees, owner-only destinations, payroll run, payout receipts | Core | Must | Owner signs every destination change |
| Sandbox anchor: SEP-10, SEP-38 firm quotes, muxed deposit addresses, bank payout, refunds | Core | Must | Nomba sandbox |
| Rate receipts on-chain + public receipt page | Core | Must | Executed rate, CBN rate, gap in bps, fee |
| Bank list and account name check | Core | Must | Shown before any money moves |
| REST API: quotes, payouts, statuses, self-serve API keys, idempotency | Developers | Must | Spec in `API.md` |
| Signed webhooks | Developers | Must | HMAC-SHA256, retries |
| Dashboard: single payout + payroll run + payees + receipts | Businesses, individuals | Must | Passkey smart wallet |
| Payee app: split, bank account, payslips | Employees, agent owners | Must | |
| x402 payout endpoint | Agents | Must | x402.org facilitator; PayLine's own since 22 Dec (testnet fees above x402.org's ceiling) |
| Balance mode: API key as an on-chain-limited signer on the treasury | Developers | Should | Spending-limit policy via smart-account-kit |
| MCP server | Agents | Should | Thin layer over the API; no wallet |
| TypeScript SDK from OpenAPI | Developers | Should | Typed client + `verifyWebhook()` |
| Agents as payees with an owner | Agents | Should | Same contract rule |
| Developer docs page | Developers | Should | Rendered from `API.md` and `openapi.yaml` |
| Naira in to USDC | All | Could | Deposit account per top-up |
| Payment links and checkout | Merchants | Won't (this hackathon) | Collections, not payouts |
| Post-quantum treasury signer | Core | Stretch | Only if confirmed on testnet |

## Step by step

### Step 0: Setup and day-1 checks (14 Dec) · **done 14 Dec, except the bank sandbox**
- [x] Monorepo: pnpm workspaces, strict TypeScript, ESLint, Vitest, CI
- [x] `@payline/shared`: 7-decimal money, split and rate/gap math with 19 unit tests
- [x] Testnet accounts: treasury (2,000 USDC), anchor (1,000 USDC float), settler, created by `pnpm setup:testnet`. USDC is bought with friendbot XLM on the testnet DEX, so no faucet is needed.
- [x] Passkey wallets: **`smart-account-kit`** (stellar org, OpenZeppelin smart accounts, same Stellar SDK 17)
- [x] x402 facilitator: **x402.org** (supports `stellar:testnet`, fees sponsored, no key). OpenZeppelin Channels needs a key; kept as an option.
- [x] Measured payees per call: **66** on testnet (see below)
- [x] Sandbox bank chosen 15 Dec: Nomba (Paystack and Flutterwave block transfers without a registered business; see MEMORY.md)
- [ ] Confirm the judging criteria on the DoraHacks page (it blocks automated reads)

**Per-call limit (measured).** `contracts/payroll_bench` does the same per-payee work as `run_payroll`. `pnpm bench:limit` binary-searched with real testnet transactions: 66 payees succeed ([tx](https://stellar.expert/explorer/testnet/tx/00fa8e6900c205dce5afa7e481cf06c4c1388dfd4b3d03b4386124baf4b1ccfa)) and 67 fail. The binding limit is the **16,384-byte event budget per transaction**: each USDC transfer emits about 248 bytes. CPU use at 66 payees is about 39M instructions, well under its limit.

Consequences for the contract:
- Receipts are written to storage and **not** emitted as one event per payee; one compact `run` event summarises each call. Per-payee events would halve capacity.
- Naira legs are summed into **one** transfer to the anchor per call.
- Production calls are capped at **50 payees** for headroom; larger payrolls use several calls under one run id.

### Step 1: Contract and tests (15-17 Dec), Must · **done 15 Dec**
- [x] `payline_registry`: `invite_payee`, `accept_invite`, `set_destination`, `remove_payee`, `run_payroll` (max 50 legs, one event), `record_payout`, `mark_bank_paid`, `mark_refunded`, reads
- [x] 13 contract tests + 2 math tests: owner-only destinations (admin, treasury, stranger and agent key refused); stale previews refused; splits validated; receipts append-only; runs, payees and payouts paid once; treasury signature required; settler-only records
- [x] Deployed to testnet: [`CBLE4GXVGME2EKJHBLEFOWE2WRYNBG7VZ5KXM2RYVS5OCK6B6XFQ23BT`](https://stellar.expert/explorer/testnet/contract/CBLE4GXVGME2EKJHBLEFOWE2WRYNBG7VZ5KXM2RYVS5OCK6B6XFQ23BT) (redeployed 18 Dec with the review fixes; the first deploy was `CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP`)
- [x] `pnpm smoke:registry` on testnet: invite, accept, payroll with the live CBN rate, refused redirect ([payroll tx](https://stellar.expert/explorer/testnet/tx/34bd8c3eafe72752679d467a16e79cbfa32950d33fd54651096316a7e74a05f9) on the first deploy; [again on the 18 Dec redeploy](https://stellar.expert/explorer/testnet/tx/522f1f5c4e5e9c2945cb0939987107bae7de9f341d145a4d1530a9c5e7163fae))
- [x] `bankRef()` (HMAC) and `fetchCbnUsdRate()` in `packages/shared` (26 tests)

### Step 2: Sandbox anchor and bank rail (17-19 Dec), Must
- [x] HTTP (done 15 Dec): SEP-10 `/auth`, SEP-38 `/sep38/info`, `/prices`, `/price`, `POST /quote`, `GET /quote/:id`, Payline `POST /payouts`, `GET /payouts/:id`, and `/.well-known/stellar.toml`; checked live with a real SEP-10 login and a Nomba name lookup
- [x] Quote engine: CBN rate, published 1% anchor spread, 0.5% fee as its own line, account name from the bank, firm for 5 minutes (done 15 Dec)
- [x] Muxed deposit address per payout; the watcher polls Horizon from a saved cursor and matches deposits by muxed id (done 15 Dec)
- [x] `packages/bank-rail`: `BankRail` interface and Nomba adapter (banks, name lookup, transfer, status check with credentials), 15 tests; `pnpm smoke:bank` passes live against the Nomba sandbox (done 15 Dec)
- [ ] Nomba sandbox credentials for final status, if a CAC-free signup turns up; until then transfers stay `pending`
- [x] Settle: deposit seen, receipt via `record_payout`, bank transfer, `mark_bank_paid` once the provider confirms; refunds to `refund_to` with `mark_refunded` (done 15 Dec). `pnpm smoke:anchor` passes live: [paid path deposit](https://stellar.expert/explorer/testnet/tx/789809bc588546903c43a85b52f8473fe0def664f23b9ef08d78ff21d106890a), [receipt](https://stellar.expert/explorer/testnet/tx/042a5e6b5f423e426797683e57f9f6878cd6b4651f70d868cc0cfb0280788b38), [bank-refused refund](https://stellar.expert/explorer/testnet/tx/e8821d1b22ca389f4297b6567f777b78cd5f5798299bfc167fa86d6cb8197b42), [short deposit returned](https://stellar.expert/explorer/testnet/tx/09c2873cc2cbf3a96bf2ec5c20e1bf4685e56427dd59cea7624ff3b00502731f)

### Step 3: Payout API (20-21 Dec), Must
- [x] `services/api` (Fastify + Postgres): banks, resolve, quotes, payouts, list, CSV (done 15 Dec; `pnpm smoke:payouts` passes live: [deposit](https://stellar.expert/explorer/testnet/tx/81e9c3cd5ace446d002b9cba87767a52a40f67c2aa3b69f895a4d62d59e1387e), [receipt](https://stellar.expert/explorer/testnet/tx/28df3a8cc2302783297c201ddd8cdacfaae194184399752c96ce883b1d0466dc), [refund](https://stellar.expert/explorer/testnet/tx/a890ead90d8cfd1b5af46c545dbfc597ade26f2631be9b7a2b2a7b75ea7f2dd8))
- [x] Receipts endpoint with the on-chain proof (16 Dec): `GET /v1/receipts/{id}` and the agents' receipt read the contract's `receipt(Payout(id))` and say whether it matches our record
- [x] Sign-in: Privy (email or Google) for people new to crypto and Stellar SEP-10, linked to one account; organizations (done 15 Dec, `pnpm smoke:api` passes live)
- [x] Self-serve API keys (hashed at rest, `pl_test_` prefix, shown once, revocable) (done 15 Dec)
- [x] Idempotent `reference`, also across a crash between the anchor and our database (done 15 Dec)
- [x] Payout statuses from `API.md`, synced from the anchor, with an event outbox for webhooks (done 15 Dec)
- [x] Signed webhooks with retries (16 Dec): endpoints from the dashboard sign-in, derived secrets, ordered per payout, backoff for 24 hours, SSRF guard
- [x] `openapi.yaml` kept in sync and checked in CI (16 Dec): a test holds it against the registered routes, the keyless routes and the code's enums

### Scope freeze (22 Dec)
No new features after this point. Only the items in this plan and fixes.

### Step 4: Dashboard and payroll (22-24 Dec), Must
- [x] Sign-in and wallets: email or Google through Payline's own Privy app, or a Stellar wallet (Freighter on desktop, Albedo in any browser including phones, 22 Dec); either sign-in links the other. A passkey smart wallet approves money without an extension (its treasury account ran live on testnet, 18 Dec), and the relayer that pays its fees is capped per person, per wallet deploy, per IP and in total (22 Dec). Treasury and wallet balances are on the overview and the wallet page
- [x] Single payout: bank, amount, name check, quote, sign, receipt (16 Dec, signed in Freighter)
- [x] Payroll back end, no screens (16 Dec): payees from the contract, owner-only destinations, bank accounts with the anchor's name check, run preview with firm quotes, prepared `run_payroll` per 50 payees for the treasury to sign, the anchor paying banks only after reading each receipt, refunds to the payee's wallet (23 new tests)
- [x] Review fixes (16 Dec): treasury check and bounds in the contract, x402 hold released on expiry, sandbox-only "assume paid" setting, deposit cursor set before serving, per-organization limits on quotes and name checks; archival and webhook key rotation planned in ARCHITECTURE.md
- [x] Payslips and treasury back end, no screens (16 Dec): `GET /v1/payslips` for the employer and each payee's owner (agent payees under their owner), one payslip with its receipt read back from the contract and compared, `GET /v1/treasury` for the employer's USDC balance
- [x] Demo team seed (16 Dec): `pnpm seed:demo` invites and onboards Ada (70% naira), Tunde (100% naira) and Ada's Support Agent through the payroll API, each step signed by the right key, safe to re-run; tested against the API with the in-memory chain, still to be run on testnet
- [x] Redeploy `payline_registry` for the review fixes (18 Dec): `CBLE4GXVGME2EKJHBLEFOWE2WRYNBG7VZ5KXM2RYVS5OCK6B6XFQ23BT`; `pnpm smoke:registry` passes on it
- [x] Live payroll smoke test on testnet through the API (18 Dec): invite, bank account, accept, refused redirect, run, USDC leg, naira leg sent to Nomba (`API-TRANSFER-613BB-2f019bb6-...`). Legs now show the bank's `bank_transfer_id` as soon as the anchor sends them
- [x] Treasury kit deployed and `pnpm smoke:treasury-account` passes live (18 Dec). Fixed on the way: protocol 30 RPC returns `sorobanCredentialsAddressV2` auth entries, which the client now signs (the `WithAddress` preimage) in the stellar package, API and web
- [x] Payroll screens: payees, amounts, preview with quote timers, one signature per 50 payees, payslips (16 Dec)
- [x] Payee app: split, bank account, payslips; agent payees under their owner (16 Dec)
- [x] Developers page: create and revoke API keys, webhook endpoints (16 Dec)
- [x] Landing page with Personal, Business, Agents and Developers sections, and a sample-data mode for the whole dashboard (16 Dec)

### Step 5: Agents, Must (x402) · Should (MCP). Moved up to 16-18 Dec: agent payments are the centre of the pitch (see MEMORY.md, Hackathon themes), and they reuse the payout API from Step 3. Webhooks follow straight after.
- [x] `POST /v1/x402/payouts` with `@x402/core` and `@x402/stellar`, limits in code (16 Dec)
- [x] Agent demo script that pays a bank through 402 (`pnpm demo:agent`, live on testnet 16 Dec)
- [x] MCP server with the six tools in `API.md` (16 Dec): `services/mcp`, streamable HTTP and stdio, over new keyless routes (name check, indicative price, x402 receipt) with per-caller rate limits

### Step 6: SDK, docs, deploy, video (27-28 Dec)
- [x] `@payline/sdk` generated types + client + `verifyWebhook()` (16 Dec, done early): types from `openapi.yaml` with a drift test, payout methods with `PaylineError`, `raw` for every route, Web Crypto `verifyWebhook()` checked against real deliveries; private until we publish
- [x] README in the judges' order (16 Dec): a quick live check first (an agent pays a bank over x402), a status column on every surface, and what is live, built but not yet run on testnet, and not built, said plainly
- [x] AGENTS.md (notes for AI coding assistants). [ ] A developer docs page: not built; `API.md`, `openapi.yaml` and the SDK README cover the API
- [x] Hosted demo payroll (22 Dec): a separate hosted deployment (`PAYLINE_ENV=hosted`, `deploy/hosted.json`) with its own registry `CCNZ52VEBRMEXLNKOUWJS7Q4O4K4Z6Y6V2L6BNMYPIWCJT5TJE2HHOZ3` whose admin is not its treasury; `pnpm seed:demo` signs invites on chain with that admin; `POST /v1/demo/payroll` and the "Run the demo payroll" card on /demo pay the seeded team, signed by the API with the treasury key only (live run `8e955024aa77…`). VPS files in `deploy/vps` (Compose, Caddy, `pnpm hosted:env`), image built by GitHub Actions
- [ ] Balance mode: not built, and not before 29 Dec (needs the smart account as the employer treasury and an API signing path). Deposit mode stays the only funding mode
- [x] `/judge` page (21 Dec): one click runs the live checks (`verify_receipt_proof` on testnet, the API refusing an agent over its cap), five refused attacks, every proven transaction linked; drift test against `deploy/testnet.json`. `ROADMAP.md` written
- [x] Oracle rate guard and proof of reserves (21 Dec): `payline_rate_feed` (SEP-40) for the naira, Reflector for USDC, every naira receipt checked on chain (5% bands, one-hour and half-hour ages), the anchor pre-checks quotes and refunds on a refusal, `reserves()` and `GET /v1/reserves`, a live card on `/judge`. Registry redeployed as `CA6XG37G3RV6QJ64WYXHUSII752MTRTDM2OR4T3FEH5ABZTXULM6LLKL`; every contract smoke rerun on it (`docs/ORACLE.md`)
- [x] zkTLS bank proof (21 Dec): Nomba transfers go through Reclaim's attestor (zk-fetch, one attempt, refusals refunded), `payline_bank_proof` (`CAX2GBGRDXNQWYV4F5S745KMHKX6THADAIIQHOYMVUEJJIOHPMFTWJ2U` since the redeploy) checks the signed claim against the receipt; live on Payout(1014), a live card on `/judge` (`docs/BANK_PROOF.md`)
- [x] Standard Stellar anchor (21 Dec): SEP-12 customers with a bank name check, SEP-6 withdraw and withdraw-exchange, SEP-24 hosted form, SEP-31 receive, SEP-38 by `buy_amount` or `sell_amount`, memo-id deposit matching. Stellar's anchor test suite: 60/60 for SEP-1, 10, 12, 31, 38 (`docs/ANCHOR.md`)
- [x] Pre-hosting audit (21 Dec, PR #5) and testnet redeploy: `payline_registry` `CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6`, `payline_bank_proof` `CAX2GBGRDXNQWYV4F5S745KMHKX6THADAIIQHOYMVUEJJIOHPMFTWJ2U` and a new treasury kit; every live smoke rerun on them (registry, treasury account, anchor with a bank proof, SEP-6/24/31, API key, payouts, payroll, x402 agent, private receipt), `/judge` evidence updated. The CCTP funding run (18 Dec) does not touch the registry
- [x] Full anchor standards (21 Dec): SEP-6 withdraw with no amount (memo first, the quote fixed for what arrives, anything else returned), SEP-9 fields on `/sep6/withdraw`; every SEP-6 and SEP-24 withdrawal check of the suite passes (deposits are not offered); `pnpm smoke:sep` paid live through SEP-6, 24 and 31 with bank proofs
- [x] Deploy setup for the API, anchor and MCP server (16 Dec): one `Dockerfile`, `PORT` from the host, proxy hop counts for the rate limits, every setting in `DEPLOY.md`; nothing deployed yet
- [x] Web on Vercel (live at https://payline.r3ta.xyz, 19 Dec); API, anchor and MCP server on a VPS with Docker Compose and Caddy (`deploy/vps`, 22 Dec) at `api.`, `anchor.` and `mcp.payline.r3ta.xyz`. The hosted registry is `CCSVKSGEU2JJBP5NLHEW2WGCIUMTO7CFLPG5FBXXSJPBHMQEJE4BVYHJ` (`deploy/hosted.json`); the anchor renews its storage hourly (23 Dec)
- [x] Git history checked for secrets (23 Dec audit): no secret keys in the tree or history
- [x] Payroll for every business (23 Dec audit): payees belong to the employer that invited them; any business invites and pays its own team from its own account. Hosted registry redeployed as `CBDVMNAB…`; the VPS needs the new image and contract id, then a reseed of the demo team
- [ ] Demo video under 3 minutes

### Step 6b: Treasury funding over CCTP, Could (16 Dec)
- [x] `packages/chains`: Circle CCTP V2 inbound to Stellar (burn calls with the CctpForwarder hook, V2 message decoder and checks, attestation client, `mint_and_forward` sender), Circle's testnet addresses only, from Circle's docs
- [x] `POST /v1/funding/cctp`, `GET /v1/funding/cctp/{id}`, burn link, worker: credit only after the Stellar receive is confirmed; reference, burn hash and CCTP nonce each unique
- [x] Tests with mocked attestations; `pnpm --filter @payline/api smoke:funding` for a live testnet run
- [x] Live run (18 Dec): 1 Base Sepolia faucet USDC into the testnet treasury, burn `0x40ee432687cf...`, Stellar receive `938f361bc55d...`
- [ ] Solana Devnet as a source; a dashboard screen for funding

### Step 7: Submit (28 Dec)

## Demo script (3 minutes)

1. **Business (60 s).** A founder runs payroll for Ada (70% naira, 30% USDC), Tunde (100% naira) and "Support Agent", owned by Ada. One passkey signature; every payslip shows naira received, rate, CBN rate, gap in bps, fee and the transaction hash. Support Agent's pay follows Ada's split; the agent's own key cannot redirect it.
2. **The refusal (20 s).** The founder tries to change Ada's bank account. The contract rejects it.
3. **Developer (45 s).** `curl` creates a quote (account name shown), then a payout with a reference. The deposit lands on the payout's muxed address, the webhook fires `payout.paid`, and the same request repeated returns the same payout.
4. **Agent (45 s).** An AI agent asks Claude, through the MCP server, to pay ₦50,000 to a supplier. It gets a quote with the account name, pays the 402 with its own USDC, and the receipt appears.
5. **Proof (10 s).** The public receipt page reads straight from the contract.

## README order (for judges)

1. What it does (one paragraph)
2. Who it's for
3. How to run (one command: `pnpm demo`)
4. Contract ID and example transaction hashes
5. What's finished and what's sandbox
6. Prior art and how Payline differs
7. Security rules
8. Regulation and the mainnet path

## Definition of done for the Must-haves
- A judge can open the live link, run a payroll for the seeded team, and see every payslip with a transaction hash.
- The owner-only refusal is shown both in a contract test and in the UI.
- Contract tests pass in CI.
- No secret is in the repo or its history.

## Risks and fallbacks

| Risk | Effect | Fallback |
|---|---|---|
| Soroban limits cap payees per call low | Big payrolls need many calls | Several calls under one run id; document the measured limit |
| Nomba's public sandbox changes or goes down | No sandbox bank leg | The `BankRail` interface takes another provider; Flutterwave if support enables transfers |
| Passkey wallet library friction | Day lost on wallets | Freighter for the demo employer |
| x402 facilitator on testnet unreliable | Agent demo breaks | Our own facilitator: happened 22 Dec (fee ceiling), now runs inside the API |
| Quote expires during signing | Run fails | 60-second buffer, visible timers, re-quote button |
| Scope creep (four surfaces) | Core demo not polished | Scope freeze on 22 Dec. Cut order: post-quantum, naira in, docs page, SDK, MCP, balance mode, agent payees. REST API, dashboard, payroll and x402 stay. |
