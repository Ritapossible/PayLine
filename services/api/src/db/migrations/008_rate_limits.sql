-- Request counters for the rate limits, shared by every copy of the API: one
-- row per caller, route group and one-minute window. Old windows are deleted as
-- new ones arrive (rate-limit.ts).
create table rate_limits (
  key           text not null check (length(key) <= 200),
  window_start  timestamptz not null,
  count         integer not null check (count > 0),
  primary key (key, window_start)
);
create index rate_limits_window_idx on rate_limits (window_start);
