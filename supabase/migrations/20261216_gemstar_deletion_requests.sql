-- In-app "Delete my account" (required by Apple App Review 5.1.1(v), also good
-- practice for the website and Google Play). Asking to delete is a SOFT step:
-- access ends immediately and the person is unsubscribed from email, but their
-- data is only permanently erased after a 30-day grace period (so an accidental
-- or malicious request can be caught). A daily cron (/api/log-error?job=purge-deletions)
-- erases everything whose purge_after has passed.
--
-- Access: service-role only (RLS on, no policies).

create table if not exists public.gemstar_deletion_requests (
  email        text        primary key,               -- always lowercased
  requested_at timestamptz not null default now(),
  purge_after  timestamptz not null,
  status       text        not null default 'pending' check (status in ('pending','purged','cancelled')),
  purged_at    timestamptz
);

alter table public.gemstar_deletion_requests enable row level security;
