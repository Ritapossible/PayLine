-- Test USDC sent to passkey wallets by the in-app faucet (testnet only). Each
-- row is one transfer that landed: at most one per person and per wallet per
-- rolling day, all under one daily total (faucet.ts).
create table faucet_claims (
  id bigserial primary key,
  user_id text not null references users (id) on delete cascade,
  wallet text not null,
  amount bigint not null check (amount > 0),
  tx_hash text not null unique,
  created_at timestamptz not null default now()
);
create index faucet_claims_created_idx on faucet_claims (created_at);
create index faucet_claims_user_idx on faucet_claims (user_id, created_at);
create index faucet_claims_wallet_idx on faucet_claims (wallet, created_at);
