-- Payroll: payees live in the payline_registry contract; this schema keeps
-- what the API built for people to sign, the runs it previewed, and readable
-- labels for bank_refs. Money is integers: USDC in 7-decimal units, naira in
-- kobo, rates in 7-decimal fixed point.

-- Bank accounts registered through the API, by the bank_ref the anchor gave
-- them (HMAC of bank code and account number). Only the masked number is kept.
create table bank_accounts (
  bank_ref        text primary key check (bank_ref ~ '^[0-9a-f]{64}$'),
  bank_code       text not null,
  bank_name       text not null,
  account_masked  text not null,
  account_name    text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table payroll_runs (
  id               text primary key,
  organization_id  text not null references organizations (id),
  created_by       text references users (id),
  -- The contract's u64 run id. Random, so two databases on one contract never collide.
  run_id           numeric(20, 0) not null unique check (run_id > 0 and run_id < 9223372036854775808),
  reference_rate   bigint not null check (reference_rate > 0),
  reference_date   date   not null,
  gross_usdc       bigint not null check (gross_usdc > 0),
  fee_usdc         bigint not null check (fee_usdc >= 0),
  total_usdc       bigint not null check (total_usdc = gross_usdc + fee_usdc),
  naira_usdc       bigint not null check (naira_usdc >= 0),
  usdc_usdc        bigint not null check (usdc_usdc >= 0 and naira_usdc + usdc_usdc = gross_usdc),
  ngn_out          bigint not null check (ngn_out >= 0),
  legs             integer not null check (legs > 0),
  chunks           integer not null check (chunks > 0),
  created_at       timestamptz not null default now()
);
create index payroll_runs_org_idx on payroll_runs (organization_id, created_at);

-- One row per payee in a run: the destination as previewed (the contract
-- refuses the run if the owner changed it since) and the leg's numbers.
create table payroll_legs (
  run_id            text   not null references payroll_runs (id),
  payee_id          bigint not null check (payee_id > 0),
  position          integer not null,
  chunk             integer not null check (chunk >= 0),
  owner             text   not null,
  kind              text   not null check (kind in ('human', 'agent')),
  naira_bps         integer not null check (naira_bps between 0 and 10000),
  bank_ref          text   not null check (bank_ref ~ '^[0-9a-f]{64}$'),
  usdc_wallet       text   not null,
  gross_usdc        bigint not null check (gross_usdc > 0),
  naira_leg_usdc    bigint not null check (naira_leg_usdc >= 0),
  usdc_leg          bigint not null check (usdc_leg >= 0 and naira_leg_usdc + usdc_leg = gross_usdc),
  fee_usdc          bigint not null check (fee_usdc >= 0),
  ngn_out           bigint not null check (ngn_out >= 0),
  quote_id          text,
  quote_expires_at  timestamptz,
  executed_rate     bigint,
  gap_bps           integer,
  primary key (run_id, payee_id),
  check ((naira_leg_usdc = 0) = (quote_id is null))
);

-- Transactions the API built for someone else to sign: the treasury (payroll
-- chunks), the admin (invites) or a payee owner (destinations). The API only
-- submits an envelope whose hash is exactly what it built.
create table prepared_txs (
  id                 text primary key,
  organization_id    text not null references organizations (id),
  created_by         text references users (id),
  kind               text not null check (kind in ('invite_payee', 'accept_invite', 'set_destination', 'run_payroll')),
  source             text not null,
  tx_hash            text not null unique check (tx_hash ~ '^[0-9a-f]{64}$'),
  envelope_xdr       text not null,
  max_time           timestamptz not null,
  status             text not null default 'prepared' check (status in ('prepared', 'submitting', 'pending', 'succeeded', 'failed', 'expired')),
  ledger             integer,
  error              text,
  error_code         text,
  payee_id           bigint,
  payroll_run_id     text references payroll_runs (id),
  chunk              integer,
  -- A landed payroll chunk's naira legs have been registered with the anchor.
  anchor_registered  boolean not null default false,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check ((payroll_run_id is null) = (chunk is null)),
  unique (payroll_run_id, chunk)
);
create index prepared_txs_org_idx on prepared_txs (organization_id, created_at);
create index prepared_txs_open_idx on prepared_txs (status, updated_at) where status in ('submitting', 'pending');
create index prepared_txs_unregistered_idx on prepared_txs (updated_at) where status = 'succeeded' and kind = 'run_payroll' and not anchor_registered;
