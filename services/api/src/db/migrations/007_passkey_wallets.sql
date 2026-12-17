-- Passkey wallets: a treasury smart account (contracts/treasury_account) that
-- the API deploys for a person who signed in with email or Google, owned by a
-- passkey on their device. The API keeps only public data: the wallet's
-- contract address, the passkey's public key and credential id. It never holds
-- anything that can sign for the wallet; every approval is a passkey signature.

create table passkey_wallets (
  user_id          text primary key references users (id),
  -- Null while the wallet is being deployed; one wallet per person.
  contract_id      text unique check (contract_id ~ '^C[A-Z2-7]{55}$'),
  credential_id    text not null check (length(credential_id) between 16 and 1400),
  -- The 65-byte uncompressed P-256 public key, hex.
  public_key       text not null check (public_key ~ '^04[0-9a-f]{128}$'),
  -- treasury_config(): the account, registry and USDC addresses and rule ids the passkey signs against.
  rules            jsonb,
  deploy_tx        text check (deploy_tx ~ '^[0-9a-f]{64}$'),
  status           text not null default 'creating' check (status in ('creating', 'ready')),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- Single-use challenges a passkey signs to prove it is on the person's device
-- before a wallet is deployed for it.
create table passkey_challenges (
  challenge   text primary key,
  user_id     text not null references users (id),
  expires_at  timestamptz not null
);
create index passkey_challenges_expiry_idx on passkey_challenges (expires_at);

-- The wallet's owner passkey changes the wallet's own spending limit.
alter table prepared_txs drop constraint prepared_txs_kind_check;
alter table prepared_txs add constraint prepared_txs_kind_check
  check (kind in ('invite_payee', 'accept_invite', 'set_destination', 'run_payroll', 'set_wallet_limit'));
