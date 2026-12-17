# Notes for AI agents and judges

Before changing anything, read `MEMORY.md` (decisions), `ARCHITECTURE.md` (design) and `PLAN.md` (current step).

- Stellar **testnet** only. Never point anything at mainnet.
- Never commit `.env` or print secret keys.
- Only a payee's **owner** can change a destination. Never add an admin or agent path that redirects pay.
- One `run_payroll` call pays every leg and writes every receipt. Keep payments and receipts in the same transaction.
- No AI in the money path. Amounts, splits, quotes and caps are plain code.
- Agent limits are enforced in code, never in a prompt.
- Receipts are append-only. The fee is a separate line, never hidden in the rate.
- USDC on Stellar has 7 decimals. Use integer math (`i128` / `bigint`).
- Label naira screens "Live Stellar Testnet settlement · sandbox bank payout".
- Payline has its own keys, accounts and contracts. Never reuse CarePurse's.
- Commits are authored by Ritapossible only: no Co-Authored-By or other assistant attribution lines in commit messages or PR descriptions.

## Running it

Requirements: Node 22+, pnpm 10, Rust with the `wasm32v1-none` target, Stellar CLI 30+.

```bash
pnpm install
cp .env.example .env
pnpm setup:testnet           # idempotent: keys in .env, public keys in deploy/testnet.json
pnpm -F @payline/shared build
pnpm typecheck && pnpm lint && pnpm test
cd contracts && cargo test && stellar contract build
pnpm bench:limit             # optional: re-measures payees per call on testnet
```

## Layout

| Path | What |
|---|---|
| `services/anchor` | Sandbox anchor: quotes, deposits, settler (`pnpm anchor`, `pnpm smoke:anchor`) |
| `packages/stellar` | Testnet network, contract helpers and SEP-10, shared by scripts and services |
| `packages/db` | Postgres helpers: one schema per service, migrations |
| `services/api` | Payline API: Privy or Stellar sign-in, API keys, banks, quotes, payouts, x402 for agents, keyless agent routes, signed webhooks (`pnpm api`, `pnpm smoke:api`, `pnpm smoke:payouts`) |
| `services/mcp` | MCP server: six tools over the API, no wallet (`pnpm mcp` for HTTP, `pnpm mcp:stdio` for local clients) |
| `scripts/agent-pays-bank.ts` | An outside agent paying a bank through x402 with its own wallet (`pnpm demo:agent`) |
| `packages/chains` | Circle CCTP V2 inbound to Stellar: Circle's testnet addresses, burn calls, message checks, attestation client, `mint_and_forward` sender (`pnpm smoke:funding`) |
| `packages/bank-rail` | Bank payouts behind one interface (Nomba sandbox) |
| `packages/shared` | Money, split and rate/gap math (integer only) |
| `contracts/payroll_bench` | Benchmark contract used to size `run_payroll` |
| `scripts` | Testnet setup and benchmark scripts |
| `deploy` | Public testnet artefacts (account public keys, contract ids, measurements) |
| `docs` | Threat model and test evidence; the security policy is `SECURITY.md` at the root |
