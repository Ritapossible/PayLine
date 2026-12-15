-- Sandbox anchor: quotes, payouts, deposits and on-chain operations.
-- Money is stored as integers: USDC in 7-decimal units, naira in kobo,
-- rates in 7-decimal fixed point. Never floats.

create table quotes (
  id                  text primary key,
  amount_kobo         bigint not null check (amount_kobo > 0),
  pay_usdc            bigint not null check (pay_usdc > 0),
  fee_usdc            bigint not null check (fee_usdc >= 0),
  total_usdc          bigint not null check (total_usdc = pay_usdc + fee_usdc),
  offered_rate        bigint not null check (offered_rate > 0),
  executed_rate       bigint not null check (executed_rate > 0),
  reference_rate      bigint not null check (reference_rate > 0),
  reference_date      date   not null,
  reference_sha256    text   not null,
  gap_bps             integer not null,
  spread_bps          integer not null check (spread_bps between 0 and 9999),
  fee_bps             integer not null check (fee_bps between 0 and 10000),
  bank_code           text   not null,
  bank_name           text   not null,
  account_number      text   not null check (account_number ~ '^[0-9]{10}$'),
  account_name        text   not null,
  bank_ref            bytea  not null check (octet_length(bank_ref) = 32),
  expires_at          timestamptz not null,
  created_at          timestamptz not null default now()
);

-- The muxed id is part of the deposit address. A sequence (not the row id)
-- keeps it a plain unsigned 64-bit number that never repeats.
create sequence payout_mux_id start 1000 no cycle;

create table payouts (
  id                  text primary key,
  mux_id              bigint not null unique default nextval('payout_mux_id'),
  quote_id            text   not null unique references quotes(id),
  reference           text   not null unique,
  status              text   not null default 'awaiting_funds' check (status in (
                        'awaiting_funds', 'funded', 'settled', 'paying_bank', 'paid',
                        'refunding', 'refunded', 'expired', 'needs_support')),
  deposit_address     text   not null unique,
  funds_deadline      timestamptz not null,
  refund_to           text,
  deposit_tx          text unique,
  deposit_from        text,
  record_tx           text,
  bank_provider       text,
  bank_transfer_id    text,
  bank_status         text,
  bank_reference      text,
  refund_tx           text,
  fee_tx              text,
  failure             text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index payouts_status_idx on payouts (status, updated_at);

-- Every USDC payment that reached the anchor, matched or not. The primary key
-- is Horizon's operation id, so replaying the stream can never count twice.
create table deposits (
  operation_id        text primary key,
  tx_hash             text   not null,
  paging_token        text   not null,
  from_account        text   not null,
  mux_id              bigint,
  amount_usdc         bigint not null check (amount_usdc > 0),
  payout_id           text references payouts(id),
  disposition         text   not null check (disposition in ('matched', 'refund_due', 'refunded')),
  reason              text,
  refund_tx           text,
  received_at         timestamptz not null,
  created_at          timestamptz not null default now()
);
create index deposits_refund_due_idx on deposits (disposition) where disposition = 'refund_due';

-- Signed transactions are stored before they are submitted. After a crash the
-- same envelope is looked up or resubmitted, never rebuilt while it can still land.
create table chain_ops (
  id                  bigserial primary key,
  subject             text   not null,
  kind                text   not null,
  tx_hash             text   not null unique,
  envelope_xdr        text   not null,
  max_time            timestamptz not null,
  -- dropped: expired without ever landing, so a new transaction may replace it.
  -- failed: landed and failed on-chain; the subject needs a person.
  status              text   not null check (status in ('prepared', 'succeeded', 'failed', 'dropped')),
  error               text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index chain_ops_live_idx on chain_ops (subject, kind) where status in ('prepared', 'succeeded', 'failed');

create table cursors (
  name                text primary key,
  paging_token        text not null,
  updated_at          timestamptz not null default now()
);
