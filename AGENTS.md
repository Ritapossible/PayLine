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

Setup steps are added during the build. The target is `cp .env.example .env`, `pnpm install`, `pnpm demo`.
