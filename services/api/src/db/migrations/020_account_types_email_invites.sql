-- Account types, verified email and invites by email.
--
-- An organization is a business (pays people and runs payroll) or an
-- individual (gets paid, sends single payouts). Null until the person chooses
-- on their first sign-in; they can change it in Settings.
alter table organizations add column kind text check (kind in ('business', 'individual'));

-- A person's email, only ever taken from a Privy identity token Privy signed,
-- never typed in. One account per email.
alter table users add column email text check (email = lower(email) and length(email) between 3 and 254);
alter table users add column email_verified_at timestamptz;
create unique index users_email_idx on users (email) where email is not null;

-- A business invites someone by email. The on-chain invite still names a
-- Stellar address, which PayLine looks up from the invitee's own verified
-- account (their passkey wallet, else their Stellar sign-in), so an employer
-- can never choose the address a worker's pay goes to.
create table email_invites (
  id               text primary key,
  organization_id  text not null references organizations (id) on delete cascade,
  email            text not null check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(email) <= 254),
  name             text check (length(name) between 1 and 100),
  created_by       text not null references users (id),
  created_at       timestamptz not null default now(),
  -- The address the on-chain invite was prepared for, and that transaction.
  sent_owner       text,
  sent_tx_id       text,
  sent_at          timestamptz,
  cancelled_at     timestamptz
);
create unique index email_invites_open_idx on email_invites (organization_id, email) where cancelled_at is null;
create index email_invites_email_idx on email_invites (email) where cancelled_at is null;
