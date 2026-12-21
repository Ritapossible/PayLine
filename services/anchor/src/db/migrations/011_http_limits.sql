-- Bank name checks per SEP-10 account per UTC day (http/limits.ts), so the
-- anchor cannot be used as an unlimited account-number-to-name lookup.
create table name_check_counts (
  account             text   not null,
  day                 date   not null,
  count               integer not null,
  primary key (account, day)
);

-- x402 arming (S7): a wallet may have one armed payout waiting for an
-- unnamed transfer per owner, not across the whole anchor, so one owner
-- cannot block another's payer. Only Payline's API clients may arm.
drop index payouts_expected_payer_idx;
create unique index payouts_expected_payer_idx on payouts (coalesce(account, ''), expected_payer)
  where status = 'awaiting_funds' and expected_payer is not null and expected_tx is null;

-- Payroll legs belong to the account that registered them (S8): another
-- account can no longer register (run, payee) first and block the real leg.
alter table payroll_legs drop constraint payroll_legs_run_id_payee_id_key;
alter table payroll_legs add constraint payroll_legs_account_run_payee_key unique (account, run_id, payee_id);
