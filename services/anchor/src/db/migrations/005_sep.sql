-- Stellar anchor standards on top of the same payout engine:
-- SEP-12 customers, SEP-38 quotes that are not yet tied to a bank account, and
-- SEP-6, SEP-24 and SEP-31 transactions. Every transaction that moves money is
-- a row in `payouts`, so deposits, receipts, bank transfers and refunds work
-- exactly as they do for the Payline API. Nothing here pays anyone by itself.

-- SEP-12. One customer per SEP-10 account and type. Bank details are checked
-- with the bank (name check) before the customer is ACCEPTED; the readable
-- account number never leaves this database.
create table sep12_customers (
  id                  text   primary key,
  account             text   not null,
  type                text   not null check (type in ('sep6-withdraw', 'sep31-sender', 'sep31-receiver')),
  first_name          text,
  last_name           text,
  email_address       text,
  bank_number         text   check (bank_number ~ '^[0-9]{3,6}$'),
  bank_account_number text   check (bank_account_number ~ '^[0-9]{10}$'),
  bank_name           text,
  bank_account_name   text,
  status              text   not null check (status in ('NEEDS_INFO', 'ACCEPTED', 'REJECTED')),
  message             text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (account, type)
);

-- A firm SEP-38 price for a fixed naira amount, made before the bank account
-- is known (SEP-6 and SEP-31 name the receiver later). Binding it to a checked
-- bank account creates the ordinary `quotes` row the engine pays from, with
-- exactly these numbers, once.
create table sep38_quotes (
  id                  text   primary key,
  account             text   not null,
  context             text   not null check (context in ('sep6', 'sep31')),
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
  expires_at          timestamptz not null,
  bound_quote_id      text   unique references quotes(id),
  created_at          timestamptz not null default now()
);

-- SEP-6, SEP-24 and SEP-31 transactions. `payout_id` is set once the amount
-- and the bank account are fixed; from then on the status comes from the
-- payout. Before that, a SEP-24 transaction is `incomplete` while the user
-- fills in the anchor's form.
create table sep_transactions (
  id                  text   primary key,
  protocol            text   not null check (protocol in ('sep6', 'sep24', 'sep31')),
  kind                text   not null check (kind in ('withdrawal', 'withdrawal-exchange', 'receive')),
  account             text   not null,
  payout_id           text   unique references payouts(id),
  customer_id         text   references sep12_customers(id),
  sender_id           text   references sep12_customers(id),
  sep38_quote_id      text   unique references sep38_quotes(id),
  -- SEP-24: the form link is single-purpose. Only a hash of its token is kept.
  form_token_sha256   bytea  check (form_token_sha256 is null or octet_length(form_token_sha256) = 32),
  form_expires_at     timestamptz,
  lang                text,
  closed_reason       text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (protocol <> 'sep24' or (kind = 'withdrawal' and form_token_sha256 is not null)),
  check (protocol <> 'sep31' or kind = 'receive'),
  check (protocol <> 'sep6' or kind in ('withdrawal', 'withdrawal-exchange'))
);
create index sep_transactions_account_idx on sep_transactions (account, created_at desc);

-- Payments sent to the anchor's G address with a memo id are matched to the
-- payout whose muxed id equals the memo, the way SEP-6/24/31 wallets pay.
alter table deposits add column memo_id numeric(20, 0) check (memo_id >= 0 and memo_id < 18446744073709551616);
