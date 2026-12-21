-- A payment can carry any unsigned 64-bit muxed id. Payout ids come from a
-- bigint sequence, so an id of 2^63 or more names no payout; it is stored as
-- it came (numeric) and refunded as a stray deposit.
alter table deposits alter column mux_id type numeric(20, 0);
alter table deposits add constraint deposits_mux_id_range check (mux_id is null or (mux_id >= 0 and mux_id < 18446744073709551616));

-- A payment the watcher could not record. After a few failed tries it is
-- quarantined: the cursor moves past it so one bad record cannot stop every
-- payout behind it, and a person decides what to do with the USDC.
create table deposit_failures (
  operation_id        text primary key,
  tx_hash             text   not null,
  paging_token        text   not null,
  from_account        text,
  amount_usdc         text,
  payment             jsonb  not null,
  attempts            integer not null default 1,
  last_error          text   not null,
  quarantined_at      timestamptz,
  resolved_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index deposit_failures_open_idx on deposit_failures (created_at) where quarantined_at is not null and resolved_at is null;
