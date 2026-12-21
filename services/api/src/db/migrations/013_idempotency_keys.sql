-- Idempotency-Key for the POST routes that create something without a
-- reference of their own (API.md). One row per organization, key and route:
-- a hash of the request, and the answer once there is one. Kept 24 hours.
create table idempotency_keys (
  organization_id  text not null references organizations (id),
  key              text not null check (length(key) between 1 and 255),
  route            text not null,
  request_hash     bytea not null check (length(request_hash) = 32),
  status_code      integer,
  response         jsonb,
  created_at       timestamptz not null default now(),
  primary key (organization_id, key, route)
);
create index idempotency_keys_age_idx on idempotency_keys (organization_id, created_at);
