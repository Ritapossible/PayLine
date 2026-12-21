-- Retries and the way back out of needs_support.
--
-- A step that hits passing trouble (RPC or Horizon down, the bank's 5xx, a
-- busy network) is retried with a growing delay: `attempts` counts the tries
-- of the current step, `next_attempt_at` is when the next may start and
-- `last_error` says why it waits. A move to another status starts over.
--
-- needs_support records the status it stopped in (`support_from`), so an
-- operator can send it back there (pnpm -F @payline/anchor support:retry)
-- once the cause is fixed, or on to refunding.
alter table payouts
  add column attempts integer not null default 0,
  add column next_attempt_at timestamptz,
  add column last_error text,
  add column support_from text check (support_from is null or support_from in ('funded', 'settled', 'paying_bank', 'refunding'));

alter table payroll_legs
  add column attempts integer not null default 0,
  add column next_attempt_at timestamptz,
  add column last_error text,
  add column support_from text check (support_from is null or support_from in ('awaiting_receipt', 'settled', 'paying_bank', 'refunding'));

-- Stray deposits whose refund keeps failing (a contract wallet the old code
-- could not pay, an account that dropped its USDC trustline) stop at
-- refund_failed for a person instead of blocking the queue; the queue takes
-- the least recently tried first.
alter table deposits
  add column refund_attempts integer not null default 0,
  add column last_refund_attempt_at timestamptz,
  add column refund_error text;
alter table deposits drop constraint deposits_disposition_check;
alter table deposits add constraint deposits_disposition_check
  check (disposition in ('matched', 'refund_due', 'refunded', 'awaiting_quote', 'refund_failed'));
drop index deposits_refund_due_idx;
create index deposits_refund_due_idx on deposits (last_refund_attempt_at nulls first, created_at) where disposition = 'refund_due';
create index deposits_refund_failed_idx on deposits (created_at) where disposition = 'refund_failed';
