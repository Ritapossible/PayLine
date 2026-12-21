-- zkTLS bank proofs (docs/BANK_PROOF.md). transfer_ref is the reference the
-- bank transfer was sent with: pl-po-<payout> or pl-pr-<run>-<payee>, derived
-- from the on-chain receipt so the proof contract can rebuild the request.
-- Rows sent before this migration have none and were sent with their id.
-- bank_proof is Reclaim's signed claim; bank_proof_tx the prove_transfer
-- transaction, or bank_proof_error when the contract refused the claim.
alter table payouts
  add column transfer_ref text,
  add column bank_proof jsonb,
  add column bank_proof_tx text,
  add column bank_proof_error text;

alter table payroll_legs
  add column transfer_ref text,
  add column bank_proof jsonb,
  add column bank_proof_tx text,
  add column bank_proof_error text;

create index payouts_bank_proof_due on payouts (updated_at)
  where bank_proof is not null and bank_proof_tx is null and bank_proof_error is null;
create index payroll_legs_bank_proof_due on payroll_legs (updated_at)
  where bank_proof is not null and bank_proof_tx is null and bank_proof_error is null;
