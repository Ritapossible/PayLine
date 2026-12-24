# Payline memory

Every decision so far, in one place. Read this first. If a decision changes, update it here and say why.

## The product in one sentence

Payline lets businesses, individuals, developers and AI agents pay any Nigerian bank account in naira from USDC on Stellar, one payout or a whole payroll at a time. Whoever owns a payee decides where the money goes, and every naira payout prints its rate against the CBN official rate.

- **Ways in (decided 14 Dec):** dashboard for businesses and individuals; REST API with self-serve keys, webhooks and a TypeScript SDK for developers; x402 and an MCP server for AI agents. All four call one payout engine. Spec: `API.md`.
- **Model:** like 10kobo's payout flow (quote with account name, then pay, then status), but Stellar-native, with self-serve keys, published fees, on-chain receipts against the CBN rate, owner-only destinations and payroll.

- **Product name:** Payline ("Payday" was too common).
- **Hackathon:** Stellar Hacks: Full Orbit (DoraHacks). Submission window 14 to 29 December 2026, deadline **29 December 2026, 20:00 UTC**. We aim to submit on **28 December**.
- **Judging (from a third-party source, not yet confirmed on DoraHacks):** working product 30, innovation 25, market fit 25, code quality 20.
- **Team:** Ritapossible, solo build.
- **Network:** Stellar **testnet** only.

## Who uses it

| User | What they do in Payline | Why they care |
|---|---|---|
| Employer (founder, finance lead) | Funds the treasury, sets amounts, signs the payroll run | One signature, no P2P runs, a receipt per payee for the books |
| Employee or contractor | Sets their own naira/USDC split and bank account | Paid on time, part in dollars, nobody else can redirect their pay |
| Agent owner | Registers an agent as a payee and sets where its earnings go | Agent income lands in their bank or wallet under their control |
| Developer | Integrates payouts with an API key, webhooks and the SDK | Naira payouts in their own app without building bank rails |
| Third-party AI agent | Pays a Nigerian bank account in naira through x402 or MCP | Reaches the naira banking system with one HTTP call |
| Individual | Sends a single naira payout from their own USDC | No P2P trade, a receipt for every payment |
| Accountant or auditor | Opens a receipt link | Checks the rate and fee on-chain without trusting us |

## Decisions

### Scope (MoSCoW)
- **Must:** contract (payees, owner-only destinations, payroll run, payout receipts), sandbox anchor with bank rail, rate receipts, name check, REST API with keys and idempotency, signed webhooks, dashboard (single payout + payroll), payee app, x402 endpoint.
- **Should:** balance mode (API key as an on-chain-limited signer), MCP server, TypeScript SDK, agents as payees, docs page.
- **Could:** naira in to USDC.
- **Won't (this hackathon):** payment links and checkout. They are collections, not payouts, and 10kobo already does them.
- **Stretch:** post-quantum (ML-DSA) treasury signer, only if confirmed on testnet.
- **Cut order:** post-quantum, naira in, docs page, SDK, MCP, balance mode, agent payees. The REST API, dashboard, payroll and x402 stay.
- **Scope freeze:** 22 December. Full table in `PLAN.md`.

### Hackathon themes (decided 15 Dec)
Full Orbit asks for something built with what Stellar shipped in 2026: post-quantum signatures, ZK, agent payments, new stablecoins, cross-chain rails. Rita's call, after Grok's review: **agent payments are the centre of the pitch.**
- **Agent payments (x402):** Must, and the main concentration. An agent pays a Nigerian bank account over HTTP with no account: 402 with a firm quote and the bank's account name, sign, retry, settle, naira out. Limits in code. MCP server on top.
- **Owner control and rate receipts:** the trust story around the agent. Only an owner changes destinations; every payout has an on-chain receipt with the CBN rate and the fee as its own line.
- **Post-quantum (ML-DSA treasury signer):** stretch, only if it works on testnet. 23 Dec: built and live on testnet (`payline_ml_dsa_verifier`, `pnpm smoke:ml-dsa-account`): an ML-DSA-65 owner on the same smart account, SHA-256 key commitment because the account keeps at most 256 bytes per key. Not offered in the site yet.
- **ZK:** mention only. Auditability is what Nigerian payroll needs; a future idea is proving a receipt's rate without revealing the payee.
  - 16 Dec, Rita asked: private receipts built, additive (`PRIVATE_RECEIPTS.md`). Poseidon tree of paid receipts committed by `commit_receipt`, Groth16 verifier in the contract (`verify_receipt_proof`), bands not exact values (receipts are public, exact values would identify one), `context` chosen by the checker, `receipt_tag` per receipt. Single payouts: secret derived from `PROOF_SECRET` (custodial); payroll legs: payee owner commits with their own secret. Needs a redeploy (verification key compiled in). Trusted setup done 16 Dec: PSE ppot_0080_14 phase 1, one phase-2 contribution, circuit 8,267 constraints with circom2 --O2; real proof verifies in contract tests (~29M CPU). snarkjs/circomlib/circom2 are GPL-3.0 (Rita said add them).
- **Cross-chain (Circle CCTP on Stellar):** built on testnet (16 Dec, Rita asked): an employer moves USDC from Base Sepolia or Ethereum Sepolia into the Stellar treasury with Circle's own CCTP V2 contracts and CctpForwarder, `POST /v1/funding/cctp`. Still no bridge of ours and no wrapped asset. Credit only after the Stellar receive is confirmed. Every Circle address from Circle's docs (`DEPLOY.md`). Mainnet addresses documented, not wired. Solana source not built yet.

### Platform API (decided 14 Dec)
- **One engine.** Dashboard, REST API, x402 and MCP all call the same quote, settle, bank-payout and receipt code.
- **Flow:** quote (moves nothing, returns `account_name`), then payout with a `reference` (idempotent), then statuses `awaiting_funds`, `settled`, `paying_bank`, `paid`, or `expired`, `refunded`, `needs_support`.
- **Funding:** balance mode (treasury smart account; API key is an Ed25519 signer limited by an on-chain spending-limit policy the owner approves) or deposit mode (a **muxed address** per payout on the anchor account).
- **Single payouts get receipts too**, written by the settler with `record_payout`.
- **Keys:** self-serve in the dashboard, `pl_test_` prefix, stored hashed. 10kobo issues keys by hand; we don't.
- **Webhooks:** `Payline-Signature: t=..,v1=HMAC-SHA256("t.body")`, `Payline-Event-Id`, 5-minute tolerance, retries for 24 hours (built 16 Dec; see below).
- **Errors:** `{ code, message }`; codes listed in `API.md`.
- **MCP server** holds no wallet and signs nothing; money moves only through x402.
- **OpenAPI** (`openapi.yaml`) is the source of truth for the REST API and the SDK types.

### Payroll run
- **One Soroban contract call, `run_payroll`, pays every leg and writes every receipt.** A Stellar transaction that calls a contract can hold only that one operation, so a classic batch of path payments could not write receipts in the same transaction.
- **Exact naira comes from a firm SEP-38 quote**, not a path payment. The anchor commits to a fixed naira amount for a fixed USDC amount before the employer signs.
- **No AI in the money path.** The engine is plain TypeScript.
- **7-decimal integer math** for USDC (`i128`). Rounding dust goes to the USDC leg.
- **Preview refuses to continue** if any quote expires within 60 seconds, and shows the time left on every quote.
- **Run ids are idempotent.** The contract refuses a second run with the same id.
- **Size (measured 14 Dec):** 66 payees per call on testnet; the binding limit is the 16,384-byte event budget per transaction (about 248 bytes per USDC transfer). Production calls are capped at **50**; larger payrolls use several calls under one run id.
- **Events:** receipts live in contract storage; one compact `run` event per call, never one event per payee.
- **Naira legs** are summed into one USDC transfer to the anchor per call.

### Destinations
- **Only a payee's owner can change where their money goes** (`require_auth` on the owner).
- For a human, the owner is the person. For an agent, the owner is its human or company; **the agent's own key cannot redirect its earnings.**
- The employer can add, remove and set amounts, but has **no function that changes a destination**.
- A payroll leg carries the destination the employer previewed (`expected_naira_bps`, `expected_bank_ref`); if the owner changed it since, the call fails with `DestinationChanged` and the engine re-previews.
- Payees are invited by the admin and become active only when the owner accepts with a destination.
- Splits must total exactly 10000 bps.
- Only an **HMAC** of the bank account is on-chain (`BANK_REF_SECRET`, server-held). A plain SHA-256 of a 10-digit NUBAN can be brute-forced. The readable account number stays in the anchor's database.

### Rate receipt
- Reference rate: the **CBN US dollar central rate** from the CBN's public API `https://www.cbn.gov.ng/api/GetAllExchangeRates` (`currency: "US DOLLAR"`, `centralrate`, `ratedate`). 14 Dec 2026: ₦1,397.0317. Store the rate, its date, the source URL and a SHA-256 of the response body (`fetchCbnUsdRate` in `packages/shared`). Weekends and holidays use the latest published rate, and the receipt says which date it used.
- `gap_bps = (reference_rate - executed_rate) / reference_rate * 10000`. A positive gap means the payee got fewer naira than the reference.
- **The fee is never inside the rate.** It is a separate USDC amount on its own line.
- Receipts are **append-only**. Nobody can edit or delete them, including us.
- Trust note for the README: the contract records the reference rate Payline supplies; anyone can re-fetch the CBN page for that date and compare the hash. Since 21 Dec the contract also checks the CBN rate and every executed rate against an on-chain SEP-40 oracle rate (5% bands, docs/ORACLE.md); the naira feed is Payline-published from CoinGecko on testnet, and an independent naira oracle is future work.

- Bank proof (21 Dec): Reclaim zk-fetch in Builder mode (`RECLAIM_ORG_SECRET`, anchor only), attestor path (`useTee: false`; the TEE path fails behind a TLS-intercepting proxy). The attestor signs only 2xx answers, so refusals are not proved. Nomba has no idempotency, so the proved call is the transfer: one attempt, never resent. `payline_bank_proof` is immutable and bound to one registry; a new registry or attestor key means a new deploy (docs/BANK_PROOF.md).

### Naira rails (testnet)
- **Our own sandbox anchor** (`services/anchor`): SEP-10 login, SEP-38 quotes (`GET /prices`, `POST /quote`, `GET /quote/:id`), a payout watcher. Built to the Stellar spec so a licensed anchor can replace it.
- **Bank payout (decided 15 Dec): Nomba's sandbox** (`sandbox.nomba.com`), behind the `BankRail` interface in `packages/bank-rail`. Its public sandbox needs no account, key or KYC: bank list (633 banks), name lookup and transfers all work, and every transfer gets Nomba's own transaction id. Proof is saved under `bankRail` in `deploy/testnet.json` by `pnpm smoke:bank`. No real money moves.
- **Final bank status only comes from the provider.** Payline never marks a transfer paid, failed or refunded by itself. Without a Nomba account, transfers stay `pending` (Nomba reports the outcome only by webhook or status check, and both need an account; Nomba signup asks for a CAC number). With sandbox credentials (`NOMBA_CLIENT_ID`, `NOMBA_CLIENT_SECRET`, `NOMBA_ACCOUNT_ID`) the same adapter checks status and the outcome flows on-chain.
- **Nomba sandbox quirks, measured 15 Dec:** the name lookup returns a random name on every call and accepts any bank code; duplicate `merchantTxRef` is only simulated (account `0000000409`), not enforced. So Payline checks 10-digit NUBANs and bank codes itself, keeps references unique in its own records, and sends the transfer with the name shown at quote time (no second lookup). Amounts go to Nomba in naira major units, converted from kobo exactly. Test accounts: `0000000201` pending then success, `0000000202` pending then refund, `0000000451` insufficient balance.
- **A lost transfer is never resent.** If Nomba does not answer a transfer call, the payout is `outcome_unknown` until a status check settles it; only reads are retried.
- **Why not Paystack or Flutterwave (tested 15 Dec):** Paystack test mode lists banks and resolves names, but transfers fail with "You cannot initiate third party payouts as a starter business"; Paystack's docs confirm only Registered Businesses (CAC) can use Transfers, test mode included. Flutterwave test mode lists banks and resolves names, needs IP whitelisting (our container has no fixed IP), then fails with "merchant is not enabled to make transfers." Both keys stay in the environment for name checks; a support request to Flutterwave is open.
- **Testnet USDC:** Circle's testnet USDC on Stellar (issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). `pnpm setup:testnet` buys it with friendbot XLM on the testnet DEX.
- **Failed bank payout:** USDC returns to the **payee's own wallet**, never to the employer.
- **How 10kobo pays banks (checked 15 Dec in their backend code):** not Paystack. They use **Switch** (onswitch.xyz) for USDC to naira payouts, naira to USDC and account lookup, and Payscribe for airtime and data. Switch returns a one-time deposit address; the partner pays the bank itself, so 10kobo never holds naira. **Switch does not support Stellar** (USDC on Base, Arbitrum, Solana, Polygon and others; cNGN on Base and BNB Chain), and its sandbox needs a sales call.
- **Our sandbox anchor copies Switch's shape:** a deposit address per payout (our muxed `M...` address), USDC in, then the partner pays the bank. A mainnet partner then slots in behind the same `BankRail` interface without API changes.
- **The sandbox bank is for the testnet demo only.** On mainnet, a payments provider's transfers would mean holding a prefunded naira balance (custody), so mainnet uses an off-ramp partner instead.
- **Mainnet path (README only):** a licensed anchor that speaks SEP-38 and SEP-24 or SEP-31, or a naira stablecoin on Stellar. NGNC (Link) and cNGN are candidates, **unverified** for Stellar availability and liquidity. Also: Switch reached by moving USDC from Stellar to Base with CCTP. Ask Switch whether Stellar support is planned.

### Sandbox anchor (decided 15 Dec)
- **Price:** the CBN central rate less a published anchor spread (`ANCHOR_SPREAD_BPS`, default 100 = 1%), then Payline's fee (the contract's `fee_bps`, 50) as its own line. USDC needed is rounded up so the bank account always gets the full naira quoted. The quote shows the executed rate exactly as the contract recomputes it.
- **Quotes last 5 minutes** (`QUOTE_TTL_SECONDS`), and the payout's funds deadline is the quote's expiry.
- **Deposit matching:** each payout gets a muxed address (`M...`) on the anchor account; the muxed id is also the on-chain `payout_id`. Only the exact total, in time, to a payout still awaiting funds is accepted. Short, over, late, second and unknown-address deposits all go back to the sender. Payments to the anchor's plain `G` address are not deposits (liquidity top-ups) and are left alone.
- **Order of steps:** deposit matched, receipt on-chain (`record_payout`), then the bank transfer. The status moves to `paying_bank` before the transfer call, so a crash mid-call can never send a second transfer.
- **Fee earned only on success:** the fee goes to the fees account after `mark_bank_paid`. A refund returns the full total, fee included.
- **Durable on-chain steps:** every signed transaction is stored in `chain_ops` before submission. After a crash the same envelope is confirmed or resubmitted; a replacement is built only once the stored one has expired (or hit a bad sequence) and can never land. A transaction that fails on-chain stops the payout as `needs_support`.
- **One worker:** a Postgres advisory lock lets only one anchor worker act at a time. The watcher polls Horizon (not a stream) and resumes from its saved cursor.
- **Expiry:** unfunded payouts expire 5 minutes after the deadline, so a deposit that landed in time is matched first.
- **SEP-10:** challenges are signed by a dedicated key (`SEP10_SIGNING_SECRET`) that never holds money; tokens are HS256 JWTs (`SEP10_JWT_SECRET`), 1 hour. An existing account must meet its medium threshold; a new account must sign with its master key. Each signed challenge buys one token (replays refused).
- **Ownership:** quotes and payouts belong to the SEP-10 account that made them. Another account's quote or payout answers 404, never 403, so ids reveal nothing. Payout references are unique per account.
- **SEP-38 scope:** USDC to NGN only, and only a fixed naira amount (`buy_amount`); `sell_amount` is refused with an explanation. The bank account travels in extension fields `payline_bank_code` and `payline_account_number`; the quote returns `payline_bank` (masked number, resolved name) and `payline_rates` (executed rate, CBN rate, date, source hash, gap, spread, fee).

### Agents
- **Payers:** `POST /v1/x402/payouts` with `{ amount_ngn, bank_code, account_number, reference, refund_to }`. The first call returns 402 with the USDC amount, payTo, the quote and the resolved account name. The agent signs, retries with `PAYMENT-SIGNATURE`, Payline settles through the facilitator, and only then does the anchor pay the bank. Each agent wallet gets its own organization; x402 payouts are readable by id at `GET /v1/x402/payouts/{id}`.
- **Caps in code:** ₦50,000 a payout and ₦100,000 per rolling 24 hours (sandbox values), counted for the paying wallet, the refund wallet and the bank account (an HMAC of bank and number). Checked before the quote and again under advisory locks before settling. A payment the facilitator never confirmed still counts. `reference` is the idempotency key. Limits never go in an agent prompt.
- **payTo is the anchor's G address (decided 16 Dec, from a live failure).** The facilitator compares the transfer event's recipient with payTo and the USDC contract reports the base account, so a muxed payTo never verifies. The API arms the payout at the anchor with the paying wallet before settling (`PUT /payouts/{id}/payer`), then names the transaction; the anchor matches by transaction, else by sender. One armed, unnamed payout per wallet (`payer_busy`). A plain payment from a wallet that armed nothing is not a deposit; a late or wrong-amount x402 transfer is refunded.
- **Facilitator (decided 14 Dec):** x402.org, which lists `stellar:testnet` with sponsored fees and needs no key. OpenZeppelin Channels (`channels.openzeppelin.com/x402/testnet`) needs a free key; it is the alternative. Packages: `@x402/core`, `@x402/stellar`.
- **Facilitator (changed 22 Dec):** x402.org started refusing every payment: it allows 50,000 stroops of fee and a signed transfer now costs about 98,000 (nonce rent). The API runs the same @x402/stellar facilitator in process when `X402_FACILITATOR_SECRET` is set, with its own ceiling (`X402_FACILITATOR_MAX_FEE_XLM`, default 0.05). Its key holds XLM only and is used for nothing else.
- **Naira feed (changed 22 Dec):** after an outside review, the publisher left the anchor for its own service (`services/feed`, compose service `feed`, `secrets/feed.env`); the anchor refuses `RATE_FEED_SECRET` in production. It publishes only when CoinGecko and Coinbase agree within `RATE_FEED_MAX_SOURCE_GAP_BPS` (150), as their average. Still PayLine's key: an independent naira oracle (Reflector FX or a multi-publisher median) is the mainnet step. `/judge` now words proof of reserves as a floor ("not ring-fenced") and explains sandbox-assumed paid.
- **Payees:** a payee of kind `Agent` has its own address and an `owner`. Its pay follows its owner's split.

### Wallets and keys
- Passkey smart wallets for employers and payees, no seed phrases. **Library (decided 14 Dec): `smart-account-kit`** (stellar org; OpenZeppelin smart-account contracts; WebAuthn passkeys; spending-limit policies; Stellar SDK 17). It is unaudited integration software, so testnet only. Fallback for the demo employer: Freighter.
- Payee wallets are contract addresses (C...), so they hold USDC without trustlines.
- **Payline has its own keys, accounts and contracts.** Nothing is shared with CarePurse.

### Payout API (decided 15 Dec)
- **The API is an ordinary client of the anchor.** It signs in with SEP-10 using its own key (`API_ANCHOR_CLIENT_SECRET`, holds no money), finds the anchor's signing key in its `stellar.toml` (SEP-1), asks for a SEP-38 quote and creates the payout. It never reads the anchor's database, so a licensed anchor can replace ours.
- **Its own records:** quotes and payouts per organization in schema `api`, with the anchor's ids. Another organization's quote or payout answers 404.
- **Idempotency:** `(organization, reference)` returns the same payout; a different request with a used reference is `reference_used`. The anchor sees `pl:` + 40 hex of SHA-256(organization, reference), never the customer's reference, so a retry after a crash reaches the same anchor payout.
- **Statuses:** the anchor's nine, all public (`funded` and `refunding` included: hiding them made a deposit that had arrived look unpaid). Reading a payout refreshes it until it is final; a worker (one at a time, advisory lock) syncs open payouts every few seconds. A slow anchor never hides a payout: the last known state is returned.
- **Events** are written in the same transaction as the change (outbox), ordered by a sequence. `payout.settled` comes from the receipt appearing, not from seeing the `settled` status, because the anchor can pass through it between two reads (it did on testnet).
- **Nomba test accounts:** `0000000201` returns code 201 with no transaction id ("rely on web hook"); the payout honestly stays `paying_bank` / `PENDING_BILLING`. Ordinary account numbers get an `API-TRANSFER-...` id. Smoke tests use an ordinary number for the paid path.
- Unknown request fields are refused; CSV exports defuse spreadsheet formulas.

### Agent routes, MCP and webhooks (decided 16 Dec)
- **Keyless routes for agents:** `GET /v1/banks`, `POST /v1/public/bank-accounts/resolve`, `GET /v1/public/price` (indicative, from SEP-38 `GET /price`, creates no quote), the x402 routes and `GET /v1/x402/payouts/{id}/receipt`. Limited per caller IP in code (name checks 10 a minute, prices 30, x402 creation 30, reads 120; `429 rate_limited`). The limiter is in memory, fine for one API process; a shared store is needed before running several.
- **Trust proxy:** off by default. `API_TRUST_PROXY` lists the proxies (the MCP server among them) whose `X-Forwarded-For` counts, so one agent cannot spoof another's address to dodge limits.
- **MCP server (`services/mcp`):** a thin client of those routes, no database, no wallet, signs nothing. `create_payout` relays the 402 and, when the agent sends `payment_signature`, the signed payment. Streamable HTTP runs stateless with JSON responses; stdio for local clients (`pnpm --silent` keeps stdout clean).
- **Webhook endpoints are created only by a signed-in person**, never an API key, so a leaked key cannot redirect events. At most 10 per organization.
- **Secrets are derived, not stored:** `whsec_` + HMAC(`API_WEBHOOK_SECRET`, endpoint id), shown once. Rotating `API_WEBHOOK_SECRET` rotates every endpoint's secret.
- **Deliveries are queued in the event's own transaction** (outbox), and only for endpoints that existed then. Ordered per endpoint and payout: a later event waits until the earlier one is delivered or failed. Backoff 30 s doubling to 1 h, for 24 hours; timeout 10 s.
- **SSRF guard:** https and public hosts only; every send resolves through a lookup that refuses private, loopback, link-local and IPv4-mapped addresses; redirects are not followed. `API_WEBHOOK_ALLOW_PRIVATE=true` is for local tests only.
- **Receipt proof (decided 16 Dec):** receipts carry `on_chain`, the contract's own receipt read by simulating `receipt(Payout(id))` (all-zero source account, nothing signed), compared field by field with our record: `verified`, `mismatch`, `not_written` or `unavailable`. The bank account is an HMAC on-chain and is not compared. Paid and refunded reads are cached 6 hours, open ones 15 seconds. An RPC outage never hides a receipt.
- **openapi.yaml is checked in CI (16 Dec):** a test holds it against the routes the server registers (both ways), checks that GET routes marked `security: []` are exactly the ones that answer without sign-in, and that error codes, payout statuses and webhook events match the code. The sandbox cannot reach Soroban RPC, so the live read is untested here; unit tests decode a real `Receipt` ScVal.
- **Race fixed 16 Dec:** two identical `POST /v1/payouts` at once could answer `quote_used` to the second; it now gets the same payout.

### SDK (decided 16 Dec)
- `@payline/sdk` uses `openapi-typescript` for types (committed `src/schema.ts`, a test fails on drift) and `openapi-fetch` for requests. Friendly methods cover the API-key routes; `raw` covers the rest.
- `verifyWebhook()` uses Web Crypto so it runs outside Node too, and must be given the raw body.
- The package is marked private. Publishing it to npm is a public step and waits for Rita's yes.

### Payroll back end (decided 16 Dec)
- **Every business is an employer (23 Dec, replaces "one employer per contract").** Each payee records the employer that invited it. `invite_payee`, `remove_payee`, `reinvite_payee` and `run_payroll` take the employer and need its signature; a run pays only that employer's payees from that employer's balance (`NotEmployer`, #35). The admin is now only the operator: it can set the bank-proof gate once, nothing else. In the API a business pays from its Stellar sign-in or passkey wallet, fixed on its first invite or run (`organizations.employer_account`); payees and individual accounts get 403. API keys never reach payroll routes.
- **The API holds no signing key.** It prepares unsigned transactions (invites and `run_payroll` chunks for the employer's account, destinations for the payee's owner) and submits only an envelope whose hash is exactly the one it built. Only the signed-in owner gets a destination transaction, and only the owner's signature makes it valid on-chain.
- **Payroll quotes** sell exactly the naira leg's USDC, with no fee inside; the contract charges the fee on top. All quotes in a run must share one CBN rate and date, or the preview is refused and tried again.
- **Timing:** each chunk's `max_time` is 15 seconds before the earliest quote expires; a preview with under 60 seconds to sign is refused. The anchor refuses (needs support) a receipt that closed more than 60 seconds after its quote expired.
- **Chunks** of 50 are built from consecutive treasury sequence numbers, so they can be signed together and must be sent in order. Another treasury transaction in between (an invite, say, since admin and treasury are one account on testnet) makes the later chunks fail before running; preview again.
- **The anchor pays a bank only after reading the on-chain receipt** and finding it matches the quote. A failed bank refunds the naira leg's USDC to the payee's own wallet from the receipt (contract wallets by token transfer, G accounts by payment), then `mark_refunded`. The fee is not refunded.
- **run_id** is a random 63-bit number, so two databases on one contract never collide. The same call prepared twice from the same sequence number has the same hash and is kept as one transaction.
- **Tested with fakes:** the sandbox cannot reach Soroban RPC, so an in-memory registry that checks signatures and the contract's rules stands in. A live run on testnet is still to do.

### Payslips (decided 16 Dec)
- A payslip is one leg of a run whose `run_payroll` landed; previews are not payslips. Id is `<payroll run id>-<payee id>`.
- The employer sees all payslips; anyone else sees only those of payees whose owner is their Stellar sign-in, so an owner sees their agent payees' too. Not found, never forbidden, for anyone else.
- `GET /v1/payslips/{id}` reads `receipt(Payroll(run, payee))` from the contract and compares gross, both legs, naira, fee, rates, date and quote id (executed rate and gap only for naira legs; the contract stores 0 for USDC-only legs).
- `GET /v1/treasury` is employer-only: treasury account, USDC balance, fee bps.

### Demo team (decided 16 Dec)
- `pnpm seed:demo` builds the demo script's team through the API, never straight on the contract: Ada (70% naira, 30% USDC), Tunde (100% naira), Support Agent (agent payee owned by Ada, following her split, paid to her wallet and bank).
- Keys `DEMO_ADA_SECRET`, `DEMO_TUNDE_SECRET`, `DEMO_SUPPORT_AGENT_SECRET` are created once in `.env`; the team is saved under `demo` in `deploy/testnet.json`. Re-running reuses payees and only changes a split with its owner's signature.

### Deploy setup (decided 16 Dec)
- One image (`Dockerfile` at the root) for the API, anchor and MCP server; the start command picks the service (`node --import tsx services/<name>/src/main.ts`). No secret in the image; `.dockerignore` keeps `.env` out.
- Each service listens on `PORT` from the host when its own `*_PORT` is empty.
- `API_TRUST_PROXY` and `MCP_TRUST_PROXY` take a hop count; `1` behind Railway, so a forged `X-Forwarded-For` cannot dodge the per-IP limits. `true` (leftmost address) is only for a proxy that overwrites the header.
- `ANCHOR_URL` on the API must equal the anchor's `ANCHOR_BASE_URL` (SEP-10 home domain). Treasury, fees, demo and agent-demo keys never go on a server. Steps and every variable in `DEPLOY.md`. Nothing is deployed; accounts on a host are Rita's to open.

### Review fixes (decided 16 Dec, from a code review Rita forwarded)
- **Contract:** `run_payroll` checks the treasury balance before moving anything (`InsufficientBalance` = 19, API `treasury_short`); rates, USDC and kobo are bounded at 10^15 with checked math. Soroban is atomic, so there was never a partial run; this is for clear errors. Needs a redeploy (new contract id) to take effect on testnet.
- **x402 hold:** a payment stuck in `settling` or `unknown` is released when its payout expires, so it stops counting against the caps and the reference can be reused. Settled payments keep counting.
- **Sandbox bank:** `SANDBOX_ASSUME_PAID_AFTER_SECONDS` (default 0, off) lets the anchor treat a transfer as paid after that long, only when the rail cannot query status (public Nomba sandbox without credentials). The receipt's bank reference starts `sandbox-assumed-` and the log says SANDBOX ONLY. Never set it outside the sandbox.
- **Deposit cursor:** the anchor sets its Horizon cursor before it serves, and refuses to start if the cursor is missing while payouts exist, rather than skipping or replaying history.
- **Rate limits** on quotes (60 a minute), name checks and bank-account registration (30) and payroll previews (10) are per organization, for API keys and signed-in users alike.
- **Webhook secrets stay derived** (trade-off and rotation plan in ARCHITECTURE.md). **Storage archival** is a plan in ARCHITECTURE.md, not built.

### Sign-in (decided 15 Dec)
- **Two ways in, one account.** People new to crypto sign in with **Privy** (email or Google, no seed phrase), the same pattern as CarePurse. People with a Stellar wallet sign in with **SEP-10** (sign a challenge). The passkey smart-wallet plan (`smart-account-kit`) stays: it is how a signed-in employer approves money, not how they log in.
- Each sign-in method is an **identity** (`privy` + `did:privy:...`, or `stellar` + `G...`). A user can link one of each: send the other method's token while signed in (`POST /v1/me/sign-in-methods`). An identity that already belongs to another account is refused (409), never moved or merged.
- The first sign-in creates the user and an organization they own. Money, API keys and payouts belong to the organization.
- Privy tokens are ES256 JWTs (issuer `privy.io`, audience = our app id), checked with Privy's published keys; no Privy secret is needed to sign in. **Payline uses its own Privy app** (`PRIVY_APP_ID`); without it, email sign-in answers 503 and Stellar sign-in still works.
- The API runs its own SEP-10 (`API_SEP10_SIGNING_SECRET`, `API_SESSION_SECRET`), separate from the anchor's, so the anchor stays replaceable by a licensed one.
- **API keys:** `pl_test_` + 192 random bits, shown once, stored as SHA-256. Created and revoked only by a signed-in person (a key cannot manage keys). At most 20 active keys per organization. Revocation takes effect on the next request.
- The dashboard sends bearer tokens, never cookies, and CORS allows only the origins in `API_CORS_ORIGINS`. Request bodies with unknown fields are refused, not silently trimmed.

### Account types and invites by email (decided 23 Dec)
- **Two account types, chosen at the first sign-in:** business (pays a team, invites by email, has Developers) or individual (gets paid, sends single payouts). Changeable in Settings. AI agents and developers don't get an account type: agents connect over MCP and x402, developers with API keys and the SDK.
- **The email comes only from Privy's signed identity token** (`POST /v1/me/email`), for one of the person's own Privy sign-ins. The browser never states an email. One account per email (409).
- **The employer never picks an address.** An email invite resolves to the invitee's own wallet (passkey wallet first, else their Stellar sign-in) on the server, and the on-chain `invite_payee` names that address. The invitee still accepts and chooses their destination with their own key.
- Any business can invite people and run payroll on the shared registry; nobody needs their own contract.

### Wallet names (23 Dec)
- Freighter is now called **Varial** (DoraHacks resources page). Screens say Varial; code names (`connectFreighter`, `@stellar/freighter-api`) stay.

### Wording
- Every naira screen says: **"Live Stellar Testnet settlement · sandbox bank payout"**.
- A payslip status reads "Settled on Stellar", then "Paid to bank".
- Say "naira" and "USDC" in plain words. Give the gap as bps plus a plain sentence, for example "You received 0.8% fewer naira than the CBN rate".
- No long dashes in writing.

### Regulation (stated in the README)
- This is a testnet prototype. Mainnet needs licensed partners for naira payouts, and Payline holds no customer naira itself.
- Rules to plan for: SEC Nigeria digital-asset rules (ARIP), CBN rules on foreign-currency stablecoins and payments, KYC and AML for employers, payees and agent owners.
- Nigeria's Labour Act expects wages in legal tender. The default split for Nigerian employees is naira-first; whether a USDC share counts as wages needs legal advice.

- **Web app (16 Dec):** `apps/web`, Next.js. Float colours (warm off-white, near-black, teal to blue to sand used once, on the home headline) with a CarePurse-style light header. The name is written "PayLine" in the UI. Audience pages for Personal, Business, Agents and Developers, and `/demo` with no sign-up: a sample payout walk-through, keyless sample JSON at `/api/demo`, `/api/demo/resolve` and `/api/demo/quote` (₦1,000 to ₦500,000, every response `sample: true`), and `/llms.txt`. Sign-in is a Stellar wallet (Freighter), or email or Google through Privy when `NEXT_PUBLIC_PRIVY_APP_ID` is set (wallet-only when it is empty, malformed or Privy fails to load). Privy loads on demand, never server-side, with no embedded wallet; the dashboard asks Privy for a fresh access token per API call and stores none. An email session can look around and set up, but approving money needs a linked Stellar wallet ("Link a Stellar wallet" in the account card and on My pay); a wallet session can "Add email or Google". The passkey wallet is not built. Photos come from Unsplash under its licence, credited in `apps/web/PHOTOS.md`. No glows, no gradient text beyond the hero, no icon-tile grids (Rita asked to avoid AI-looking design).

- **Demo video, bank leg (decided 24 Dec):** there is no Nomba dashboard to film (the public sandbox has no account). Show that the bank call is real, not simulated: Nomba's `API-TRANSFER-…` id on the receipt, then the zkTLS bank proof on `/judge` (Reclaim attestor's signature over Nomba's answer, checked by `payline_bank_proof`, with its stellar.expert transaction), optionally `pnpm smoke:bank`. Never claim real naira moved; don't feature the sandbox's random account name. Script: DEMO_GUIDE.md section 4b. Screenshots in `docs/screenshots/`.
- **Full Orbit rules (read 24 Dec):** only work done from 14 Dec 16:00 UTC is scored, and the repo at the deadline (29 Dec 20:00 UTC) is judged. Public repo, testnet or mainnet with contract IDs or hashes, run instructions or a live link; video optional. Scores: working product 30, innovation 25, market fit 25, code quality 20. Unconfirmable claims count as not done; misleading content aimed at the judging disqualifies. PayLine's first commit is 14 Dec, after the opening.
- **Mainnet off-ramp candidate:** Linq for Business (USDC on Stellar to NGN, invite-only, mainnet only, no sandbox). Named in the README, not integrated; this build stays on testnet.

## Prior art (check each claim before it goes in the README)

| Prior art | What it does | How Payline differs |
|---|---|---|
| Stellar Disbursement Platform (SDF) | Bulk payouts to recipient wallets | Naira bank legs, owner-only destinations, rate receipts |
| Toku, Deel, Rise, Bitwage | Crypto payroll services | Not open, no on-chain rate proof, employer controls destinations |
| Zebec on Stellar | Streaming payroll with cash-out | No owner-controlled splits or naira receipts |
| Open-source Soroban payroll contracts | Streaming or scheduled pay | No bank payout or rate proof |
| 10kobo (NEAR) | Agents and people pay Nigerian banks | Payroll, owner-only rule, Stellar-native, receipts vs CBN |
| TillFX (Celo) | Merchant till and naira cash-out | Shops, not payroll or agent payees |

## Open questions
- Can NGNC or cNGN be used on Stellar testnet today?
- Is ML-DSA verification live on Stellar testnet?
- Should the USDC share be capped for Nigerian employees?
