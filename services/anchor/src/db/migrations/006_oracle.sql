-- The price oracles' naira per USDC (7 decimals) when the quote was offered.
-- The contract checks every naira rate against the same oracles when it writes
-- the receipt (docs/ORACLE.md); null for quotes made before the check existed.
alter table quotes add column oracle_rate bigint check (oracle_rate is null or oracle_rate > 0);
