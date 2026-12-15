-- Payline accounts. A person signs in with Privy (email or Google, for people
-- who have never used crypto) or with a Stellar account (SEP-10). Each sign-in
-- method is an identity; one user can link both. Money belongs to an
-- organization, which a user owns; API keys and payouts hang off the organization.

create table users (
  id          text primary key,
  created_at  timestamptz not null default now()
);

create table identities (
  provider      text not null check (provider in ('privy', 'stellar')),
  subject       text not null,
  user_id       text not null references users (id),
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  primary key (provider, subject),
  -- A user has at most one identity of each kind, so linking never silently replaces one.
  unique (user_id, provider)
);

create table organizations (
  id          text primary key,
  name        text not null check (length(name) between 1 and 100),
  created_at  timestamptz not null default now()
);

create table memberships (
  organization_id  text not null references organizations (id),
  user_id          text not null references users (id),
  role             text not null check (role in ('owner')),
  created_at       timestamptz not null default now(),
  primary key (organization_id, user_id)
);
create index memberships_user_idx on memberships (user_id);

-- API keys are shown once. Only a SHA-256 of the secret is stored; the secret
-- has 192 random bits, so a fast hash is enough and lookups stay indexed.
create table api_keys (
  id               text primary key,
  organization_id  text not null references organizations (id),
  name             text not null check (length(name) between 1 and 60),
  secret_hash      bytea not null unique check (length(secret_hash) = 32),
  -- The first characters of the secret, shown in the dashboard to tell keys apart.
  hint             text not null,
  created_by       text not null references users (id),
  created_at       timestamptz not null default now(),
  last_used_at     timestamptz,
  revoked_at       timestamptz
);
create index api_keys_organization_idx on api_keys (organization_id, created_at);

-- SEP-10 challenges are single use: a signed challenge buys one token.
create table sep10_challenges (
  tx_hash     text primary key,
  account     text not null,
  expires_at  timestamptz not null
);
create index sep10_challenges_expiry_idx on sep10_challenges (expires_at);
