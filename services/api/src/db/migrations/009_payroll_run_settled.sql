-- payroll_run.settled: sent once, when every leg of a run has reached a final
-- status. closed_at marks a run whose legs are all final (with or without an
-- event: a run that never landed sends none); the worker checks open runs no
-- more often than next_close_check_at.
alter table payroll_runs
  add column closed_at            timestamptz,
  add column next_close_check_at  timestamptz not null default now();
create index payroll_runs_open_idx on payroll_runs (next_close_check_at) where closed_at is null;

-- Runs from before this event existed are not announced now.
update payroll_runs set closed_at = now() where created_at < now() - interval '2 days';
