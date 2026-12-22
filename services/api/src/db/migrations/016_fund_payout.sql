-- A passkey wallet funds a single payout: one USDC transfer to the payout's
-- muxed deposit address, signed by the wallet's passkey, sent by the relayer.
alter table prepared_txs drop constraint prepared_txs_kind_check;
alter table prepared_txs add constraint prepared_txs_kind_check
  check (kind in ('invite_payee', 'accept_invite', 'set_destination', 'run_payroll', 'set_wallet_limit', 'fund_payout'));
