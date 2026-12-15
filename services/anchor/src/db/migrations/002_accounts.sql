-- Quotes and payouts belong to the Stellar account that authenticated with
-- SEP-10. Rows created before HTTP access (smoke runs) have no owner.
alter table quotes  add column account text;
alter table payouts add column account text;
create index quotes_account_idx  on quotes  (account, created_at);
create index payouts_account_idx on payouts (account, created_at);

-- SEP-10 challenges are single use: a signed challenge buys one token.
create table sep10_challenges (
  tx_hash     text primary key,
  account     text not null,
  used_at     timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index sep10_challenges_expiry_idx on sep10_challenges (expires_at);

-- A payout reference is the caller's idempotency key, so it is unique per account.
alter table payouts drop constraint payouts_reference_key;
create unique index payouts_account_reference_idx on payouts (coalesce(account, ''), reference);
