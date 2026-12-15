-- Quotes and payouts as this API's customers see them. The anchor keeps its
-- own records; these rows hold the anchor's ids and the last state we read.
-- Money is integer units: USDC in 7 decimals, naira in kobo.

create table quotes (
  id               text primary key,
  organization_id  text not null references organizations (id),
  anchor_quote_id  text not null unique,
  amount_kobo      bigint not null check (amount_kobo > 0),
  pay_usdc         bigint not null check (pay_usdc > 0),
  fee_usdc         bigint not null check (fee_usdc >= 0),
  total_usdc       bigint not null check (total_usdc = pay_usdc + fee_usdc),
  executed_rate    bigint not null check (executed_rate > 0),
  reference_rate   bigint not null check (reference_rate > 0),
  reference_date   text not null,
  gap_bps          integer not null,
  bank_code        text not null,
  bank_name        text not null,
  account_masked   text not null,
  account_name     text not null,
  expires_at       timestamptz not null,
  created_at       timestamptz not null default now()
);
create index quotes_organization_idx on quotes (organization_id, id);

create table payouts (
  id                text primary key,
  organization_id   text not null references organizations (id),
  quote_id          text not null unique references quotes (id),
  reference         text not null,
  anchor_payout_id  text not null unique,
  status            text not null check (status in
                      ('awaiting_funds', 'funded', 'settled', 'paying_bank', 'paid', 'expired', 'refunding', 'refunded', 'needs_support')),
  funding_mode      text not null check (funding_mode in ('deposit')),
  deposit_address   text not null,
  funds_deadline    timestamptz not null,
  total_usdc        bigint not null check (total_usdc > 0),
  amount_kobo       bigint not null check (amount_kobo > 0),
  refund_to         text,
  deposit_tx        text,
  receipt_tx        text,
  refund_tx         text,
  bank_transfer_id  text,
  bank_reference    text,
  failure           text,
  -- Who created it: an API key, or a signed-in person.
  created_by_key    text references api_keys (id),
  created_by_user   text references users (id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  -- When we last read it from the anchor, and when to read it next.
  synced_at         timestamptz not null default now(),
  next_sync_at      timestamptz,
  unique (organization_id, reference),
  check ((created_by_key is null) <> (created_by_user is null))
);
create index payouts_organization_idx on payouts (organization_id, id desc);
create index payouts_sync_idx on payouts (next_sync_at) where next_sync_at is not null;

-- Every status change, written in the same transaction as the change itself.
-- Webhook delivery reads from here, so no event is lost if the process dies.
create table events (
  id               text primary key,
  -- Strict order of events, even for two written in the same millisecond.
  seq              bigint generated always as identity unique,
  organization_id  text not null references organizations (id),
  type             text not null,
  payout_id        text references payouts (id),
  data             jsonb not null,
  created_at       timestamptz not null default now()
);
create index events_organization_idx on events (organization_id, seq);
