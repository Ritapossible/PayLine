-- Inbound funding of the Stellar treasury with Circle CCTP V2. One row per
-- funding intent: the employer burns USDC on a source chain from their own
-- wallet, Circle attests the burn, PayLine's relayer calls Circle's
-- CctpForwarder on Stellar, and the treasury is credited only once that
-- Stellar transaction is confirmed. Amounts are integers: the CCTP amount and
-- fees in 6-decimal units, the Stellar credit in 7-decimal units.

create table funding_intents (
  id                   text primary key,
  organization_id      text not null references organizations (id),
  created_by_user      text not null references users (id),
  -- The caller's idempotency key: one intent per reference per organization.
  reference            text not null check (length(reference) between 1 and 100),
  source_chain         text not null,
  source_domain        integer not null check (source_domain >= 0),
  amount_units         bigint not null check (amount_units > 0),
  max_fee_units        bigint not null check (max_fee_units >= 0 and max_fee_units < amount_units),
  min_finality         integer not null,
  -- Where the USDC must go on Stellar, fixed when the intent is made.
  treasury             text not null,
  forwarder            text not null,
  hook_data            text not null,
  status               text not null default 'pending' check (status in ('pending', 'attested', 'received', 'failed')),
  burn_tx_hash         text,
  burn_submitted_at    timestamptz,
  -- From Circle's attested message.
  cctp_nonce           text,
  message              text,
  attestation          text,
  fee_executed_units   bigint check (fee_executed_units >= 0),
  -- 7-decimal USDC the treasury receives: (amount - fee executed) x 10.
  credit_units         bigint check (credit_units > 0),
  -- The Stellar mint_and_forward transaction, stored before it is sent so a
  -- crash never builds a second one that could also land.
  receive_tx_hash      text,
  receive_envelope     text,
  receive_valid_until  timestamptz,
  received_ledger      integer,
  received_at          timestamptz,
  failure_code         text,
  failure_message      text,
  checks               integer not null default 0,
  next_check_at        timestamptz not null default now(),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (organization_id, reference),
  -- A burn and a CCTP nonce can each fund one intent only.
  unique (source_domain, burn_tx_hash),
  unique (source_domain, cctp_nonce),
  check (status <> 'received' or (credit_units is not null and receive_tx_hash is not null and received_at is not null))
);
create index funding_intents_org_idx on funding_intents (organization_id, created_at desc);
create index funding_intents_due_idx on funding_intents (next_check_at) where status in ('pending', 'attested') and burn_tx_hash is not null;
