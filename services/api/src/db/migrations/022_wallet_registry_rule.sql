-- A passkey wallet made for an earlier PayLine registry gets a payroll rule for the current one:
-- the owner's passkey signs add_context_rule on the wallet itself (the admin rule).
alter table prepared_txs drop constraint prepared_txs_kind_check;
alter table prepared_txs add constraint prepared_txs_kind_check
  check (kind in ('invite_payee', 'accept_invite', 'set_destination', 'run_payroll', 'set_wallet_limit', 'fund_payout', 'connect_wallet_registry'));
