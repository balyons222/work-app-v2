-- Evidence log for disputes: one row per thing that happened to a booking (or a user's consent).
-- Written only by the server (service role). Append-only: updates, deletes and truncates are refused,
-- for every role, so a row is a reliable record of what happened and when.
-- Keep at least 2 years (card disputes can arrive months after a charge).

create table if not exists public.audit_events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),       -- server time, never sent by the client
  event text not null,                                   -- e.g. hours_submitted, pay_released (src/config/audit.ts)
  actor_type text not null check (actor_type in ('user', 'admin', 'system', 'stripe')),
  actor_id uuid,                                         -- the user or admin who acted, when there is one
  application_id uuid,                                   -- no foreign key on purpose: the record outlives the booking
  job_id uuid,
  stripe_id text,                                        -- checkout session, payment intent, charge, transfer or dispute
  ip text,
  user_agent text,
  details jsonb not null default '{}'::jsonb
);

create index if not exists audit_events_application_idx on public.audit_events (application_id, occurred_at);
create index if not exists audit_events_event_idx on public.audit_events (event, occurred_at desc);
create index if not exists audit_events_stripe_idx on public.audit_events (stripe_id) where stripe_id is not null;

-- Only the service role reads or writes it
alter table public.audit_events enable row level security;
revoke all on public.audit_events from anon, authenticated;

create or replace function public.audit_events_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'audit_events is append-only';
end
$$;

drop trigger if exists audit_events_no_change on public.audit_events;
create trigger audit_events_no_change
  before update or delete on public.audit_events
  for each row execute function public.audit_events_append_only();

drop trigger if exists audit_events_no_truncate on public.audit_events;
create trigger audit_events_no_truncate
  before truncate on public.audit_events
  for each statement execute function public.audit_events_append_only();
