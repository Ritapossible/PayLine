-- Signed webhooks. An endpoint belongs to an organization; its signing secret
-- is derived from API_WEBHOOK_SECRET and the endpoint id, so no secret is
-- stored here. A delivery row is written in the same transaction as the event
-- it carries (see payouts.ts), so no event is lost if the process dies.

create table webhook_endpoints (
  id               text primary key,
  organization_id  text not null references organizations (id),
  url              text not null check (length(url) <= 2048),
  events           text[] not null check (cardinality(events) > 0),
  created_by_user  text not null references users (id),
  created_at       timestamptz not null default now(),
  disabled_at      timestamptz
);
create index webhook_endpoints_organization_idx on webhook_endpoints (organization_id) where disabled_at is null;

create table webhook_deliveries (
  id               bigint generated always as identity primary key,
  endpoint_id      text not null references webhook_endpoints (id),
  event_id         text not null references events (id),
  -- Copied from the event, so deliveries for one payout go out in order.
  event_seq        bigint not null,
  payout_id        text,
  status           text not null default 'pending' check (status in ('pending', 'delivered', 'failed', 'cancelled')),
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_status      integer,
  last_error       text,
  delivered_at     timestamptz,
  created_at       timestamptz not null default now(),
  unique (endpoint_id, event_id)
);
create index webhook_deliveries_due_idx on webhook_deliveries (next_attempt_at) where status = 'pending';
create index webhook_deliveries_endpoint_idx on webhook_deliveries (endpoint_id, id desc);
