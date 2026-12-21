# payroll_bench (benchmark only)

**Do not deploy this contract anywhere but testnet, and never authorize it from a treasury that holds real money.**

`payroll_bench` exists to measure how many payees fit in one Soroban transaction (`pnpm bench:limit`, results in `deploy/bench-run-limit.json`). Its `run` function moves USDC out of whatever `treasury` authorizes the call, to wallets and amounts the caller chooses. It has no payees, no owner-only destinations, no oracle and no fee, so it is not a payroll contract and none of `payline_registry`'s rules apply to it.

Its numbers are also not the registry's: it reads less and writes a smaller receipt. The 50-leg limit of the real `run_payroll` (`MAX_LEGS`) is checked against the network's per-transaction limits in `contracts/payline_registry/src/test_budget.rs`.
