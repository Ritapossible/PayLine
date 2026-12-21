-- Optional daily limits per API key, set by the organization's owner: naira
-- (kobo) and USDC (7-decimal units) per rolling 24 hours, across the payouts
-- created with that key. Enforced in code when a payout is created (keys.ts).
alter table api_keys
  add column daily_limit_kobo  bigint check (daily_limit_kobo is null or daily_limit_kobo > 0),
  add column daily_limit_usdc  bigint check (daily_limit_usdc is null or daily_limit_usdc > 0);
create index payouts_key_created_idx on payouts (created_by_key, created_at) where created_by_key is not null;
