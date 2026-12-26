-- A business can take a payee off its payroll and invite them back: the contract's
-- employer-only remove_payee and reinvite_payee, signed by the business.
alter table prepared_txs drop constraint prepared_txs_kind_check;
alter table prepared_txs add constraint prepared_txs_kind_check
  check (kind in ('invite_payee', 'accept_invite', 'set_destination', 'run_payroll', 'set_wallet_limit', 'fund_payout', 'connect_wallet_registry', 'remove_payee', 'reinvite_payee'));
