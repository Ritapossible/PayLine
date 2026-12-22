-- Every fee the passkey relayer pays is counted before it is spent: sponsored
-- calls (per person) and passkey wallet deploys (per IP), all against one total.
alter table relayer_fees alter column prepared_tx_id drop not null;
alter table relayer_fees add column purpose text not null default 'call' check (purpose in ('call', 'wallet_deploy'));
alter table relayer_fees add column ip text;
alter table relayer_fees add constraint relayer_fees_purpose_shape check (
  (purpose = 'call' and prepared_tx_id is not null and ip is null) or
  (purpose = 'wallet_deploy' and prepared_tx_id is null and ip is not null)
);
create index relayer_fees_created_idx on relayer_fees (created_at);
create index relayer_fees_ip_idx on relayer_fees (ip, created_at) where purpose = 'wallet_deploy';
