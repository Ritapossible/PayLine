-- x402 payments arrive as a plain token transfer to the anchor's G address:
-- the x402 facilitator compares the transfer event's recipient with payTo, and
-- the USDC contract reports the base account there, so a muxed deposit address
-- cannot be used. The payout's owner names the paying wallet before the
-- transfer is settled ("arms" the payout), then the transaction once it has
-- settled. The watcher matches a plain transfer by its transaction first, else
-- by its sender.
alter table payouts add column expected_payer text check (expected_payer ~ '^G[A-Z2-7]{55}$');
alter table payouts add column payer_set_at timestamptz;
alter table payouts add column expected_tx text unique check (expected_tx ~ '^[0-9a-f]{64}$');
alter table payouts add constraint payouts_payer_set_check check ((expected_payer is null) = (payer_set_at is null));
alter table payouts add constraint payouts_expected_tx_payer_check check (expected_tx is null or expected_payer is not null);

-- A wallet can have one armed payout waiting for a transfer it has not named
-- yet, so a plain transfer from it without a named transaction means one payout.
create unique index payouts_expected_payer_idx on payouts (expected_payer)
  where status = 'awaiting_funds' and expected_payer is not null and expected_tx is null;
create index payouts_expected_payer_recent_idx on payouts (expected_payer, payer_set_at) where expected_payer is not null;
