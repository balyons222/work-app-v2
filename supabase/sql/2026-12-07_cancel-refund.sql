-- CANCEL & REFUND for funded roles, and contractor no-show disputes
-- Run this BEFORE deploying the feat/cancel-refund code: the app reads and writes these columns.
-- Safe to run more than once.
--
-- New applications.funding_status values (all written only by the server):
--   'no_show_reported'  organizer reported a no-show; contractor has until dispute_deadline to dispute
--   'disputed'          contractor disputed the no-show; FxD decides on /admin
--   'refunded'          cancellation settled: organizer refunded (and any late-cancel pay sent)
-- A dismissed dispute returns the row to 'funded' so the organizer can log hours and release pay.

begin;

alter table public.applications
  add column if not exists cancel_reason text,
  add column if not exists cancel_note text,
  add column if not exists cancel_requested_at timestamptz,
  add column if not exists dispute_deadline timestamptz,
  add column if not exists disputed_at timestamptz,
  add column if not exists dispute_note text,
  add column if not exists cancel_resolution text,
  add column if not exists cancel_resolved_at timestamptz,
  add column if not exists refunded_cents integer,
  add column if not exists late_cancel_cents integer;

do $$ begin
  alter table public.applications add constraint applications_cancel_reason_check
    check (cancel_reason is null or cancel_reason in ('no_show', 'event_cancelled', 'organizer_cancelled'));
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.applications add constraint applications_cancel_resolution_check
    check (cancel_resolution is null or cancel_resolution in ('refunded', 'refund_failed', 'dismissed'));
exception when duplicate_object then null; end $$;

-- No client write grants: the 2026-11-15 hardening only lets users update (status, actual_hours),
-- so these columns can only be written by the service role (the API routes).

-- Finds no-show reports whose dispute window has passed (used by the daily job)
create index if not exists applications_no_show_deadline_idx
  on public.applications (dispute_deadline)
  where funding_status = 'no_show_reported';

commit;

-- Check:
-- select column_name from information_schema.columns
--  where table_name = 'applications' and column_name in ('cancel_reason', 'dispute_deadline', 'refunded_cents');
