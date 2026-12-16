-- Payroll: bank accounts by bank_ref, payroll quotes and the legs the anchor pays.
--
-- On-chain a destination names its bank account only by bank_ref, an HMAC of
-- the bank code and account number under BANK_REF_SECRET. The anchor holds the
-- secret, so it alone can turn an account into a ref; the readable account
-- stays here.
create table bank_accounts (
  bank_ref            bytea  primary key check (octet_length(bank_ref) = 32),
  bank_code           text   not null,
  bank_name           text   not null,
  account_number      text   not null check (account_number ~ '^[0-9]{10}$'),
  account_name        text   not null,
  checked_at          timestamptz not null default now(),
  created_at          timestamptz not null default now()
);

-- Which SEP-10 accounts registered a bank account and may read it back or
-- quote against it. bank_ref is public on-chain; the name behind it is not.
create table bank_account_access (
  bank_ref            bytea  not null references bank_accounts(bank_ref),
  account             text   not null,
  created_at          timestamptz not null default now(),
  primary key (bank_ref, account)
);

-- A payroll quote sells an exact USDC amount (the payee's naira leg) for
-- naira. Payline's fee is charged by the contract on the gross amount, so a
-- payroll quote carries no fee of its own.
alter table quotes add column kind text not null default 'payout' check (kind in ('payout', 'payroll'));
alter table quotes add constraint quotes_payroll_fee_check check (kind = 'payout' or fee_usdc = 0);

-- One row per naira leg of a payroll run, registered by the API after the
-- run_payroll transaction lands. The anchor pays the bank only after reading
-- the leg's receipt on-chain and finding it matches the quote exactly.
create table payroll_legs (
  id                  text   primary key,
  run_id              numeric(20, 0) not null check (run_id >= 0 and run_id < 18446744073709551616),
  chunk               integer not null check (chunk >= 0),
  payee_id            bigint not null check (payee_id > 0 and payee_id < 4294967296),
  quote_id            text   not null unique references quotes(id),
  account             text   not null,
  status              text   not null default 'awaiting_receipt' check (status in (
                        'awaiting_receipt', 'settled', 'paying_bank', 'paid',
                        'refunding', 'refunded', 'abandoned', 'needs_support')),
  usdc_wallet         text,
  receipt_ledger      integer,
  bank_provider       text,
  bank_transfer_id    text,
  bank_status         text,
  bank_reference      text,
  refund_tx           text,
  failure             text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (run_id, payee_id)
);
create index payroll_legs_status_idx on payroll_legs (status, updated_at);
create index payroll_legs_account_run_idx on payroll_legs (account, run_id);
