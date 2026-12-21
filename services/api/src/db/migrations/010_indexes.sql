-- Indexes for the queries that run on every request or every worker pass.

-- x402 daily caps: payouts that count, in the last 24 hours (x402.ts #checkDaily).
create index payouts_x402_at_idx on payouts (x402_at) where x402_state is not null;
-- The CSV export and key limits: an organization's payouts by time.
create index payouts_org_created_idx on payouts (organization_id, created_at);
-- Payslips for a payee owner (payroll.ts listPayslips).
create index payroll_legs_owner_idx on payroll_legs (owner);
-- The worker's expiry of unsigned transactions.
create index prepared_txs_prepared_idx on prepared_txs (max_time) where status = 'prepared';
-- Webhook delivery order: an earlier pending delivery for the same payout and endpoint holds later ones back.
create index webhook_deliveries_order_idx on webhook_deliveries (endpoint_id, payout_id, event_seq) where status = 'pending';
