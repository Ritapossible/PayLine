-- A payout being created with a capped API key holds its amount against the
-- key's daily limits while the anchor is asked for it, so the key's lock is
-- not held across that call. The hold goes when the payout is recorded (in the
-- same transaction) or the request fails, and stops counting at expires_at if
-- the process dies in between.
create table key_limit_holds (
  key_id       text not null references api_keys (id) on delete cascade,
  reference    text not null,
  amount_kobo  bigint not null check (amount_kobo > 0),
  total_usdc   bigint not null check (total_usdc > 0),
  expires_at   timestamptz not null,
  primary key (key_id, reference)
);
