-- SEP-6 withdrawals opened without an amount (docs/ANCHOR.md). The wallet is
-- given a memo now and may send any amount within the limits before the
-- deadline; the firm quote is made when the USDC arrives, and the payout then
-- runs like any other. open_mux_id comes from the payout sequence, so the
-- payout made later keeps the same memo and deposit address.
alter table sep_transactions
  add column open_mux_id bigint unique,
  add column open_deadline timestamptz,
  add constraint sep_transactions_open_check check ((open_mux_id is null) = (open_deadline is null)),
  add constraint sep_transactions_open_kind_check check (open_mux_id is null or (protocol = 'sep6' and kind = 'withdrawal'));

-- A payment for an open withdrawal waits as 'awaiting_quote' until the quote
-- is made; then it is 'matched' to the payout, or 'refund_due' if no quote
-- could be made for that amount.
alter table deposits drop constraint deposits_disposition_check;
alter table deposits add constraint deposits_disposition_check check (disposition in ('matched', 'refund_due', 'refunded', 'awaiting_quote'));
alter table deposits add column sep_transaction_id text references sep_transactions(id);
create unique index deposits_one_per_open_withdrawal on deposits (sep_transaction_id) where disposition in ('awaiting_quote', 'matched');
create index deposits_awaiting_quote_idx on deposits (received_at) where disposition = 'awaiting_quote';
