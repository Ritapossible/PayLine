-- Server-side sign-out. A token is refused when its session was ended
-- (revoked_sessions) or was issued before the person signed out everywhere
-- (users.sessions_valid_after). user_sessions lists the sessions a person has
-- used, so "sign out everywhere" can end the ones that keep refreshing.
alter table users add column sessions_valid_after timestamptz;

create table user_sessions (
  session_key     text primary key,
  user_id         text not null references users (id) on delete cascade,
  remember_until  timestamptz not null
);
create index user_sessions_user_idx on user_sessions (user_id);

create table revoked_sessions (
  session_key     text primary key,
  user_id         text not null references users (id) on delete cascade,
  remember_until  timestamptz not null,
  revoked_at      timestamptz not null default now()
);
create index revoked_sessions_until_idx on revoked_sessions (remember_until);
