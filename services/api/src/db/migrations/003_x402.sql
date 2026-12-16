-- x402: AI agents pay with no account. Each agent wallet (its refund address)
-- gets its own organization, so references, ownership and listing work as
-- they do for API keys. Limits are enforced from these rows, in code.

create table agents (
  address          text primary key check (address ~ '^G[A-Z2-7]{55}$'),
  organization_id  text not null unique references organizations (id),
  created_at       timestamptz not null default now()
);

alter table payouts add column created_by_agent text references agents (address);
alter table payouts drop constraint payouts_check;
alter table payouts add constraint payouts_created_by_one check (num_nonnulls(created_by_key, created_by_user, created_by_agent) = 1);

-- The bank account, as a keyed hash, so daily limits per account need no stored account number.
alter table quotes add column account_ref bytea check (account_ref is null or length(account_ref) = 32);

-- x402 payment state of a payout:
--   settling  a verified payment is being settled; it already counts toward the limits
--   settled   the facilitator settled it on Stellar (x402_tx)
--   unknown   the facilitator did not answer; money may have moved, so it still counts
alter table payouts
  add column x402_state      text check (x402_state in ('settling', 'settled', 'unknown')),
  add column x402_payer      text,
  add column x402_tx         text,
  add column x402_at         timestamptz;
create index payouts_x402_payer_idx on payouts (x402_payer, x402_at) where x402_state is not null;
create index payouts_x402_agent_idx on payouts (created_by_agent, x402_at) where x402_state is not null;
