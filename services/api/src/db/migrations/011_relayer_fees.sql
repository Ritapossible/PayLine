-- What the passkey relayer has paid in network fees for each person's calls,
-- so a daily budget per person holds across every copy of the API. One row per
-- sponsored send, with the transaction's maximum fee (what it can cost at most).
create table relayer_fees (
  id               bigint generated always as identity primary key,
  user_id          text not null references users (id),
  prepared_tx_id   text not null references prepared_txs (id),
  stroops          bigint not null check (stroops > 0),
  created_at       timestamptz not null default now()
);
create index relayer_fees_user_idx on relayer_fees (user_id, created_at);
