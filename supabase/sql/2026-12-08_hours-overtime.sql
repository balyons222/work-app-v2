-- CONTRACTOR-SUBMITTED HOURS, AUTO-RELEASE, AND OVERTIME
-- Run this BEFORE deploying the feat/hours-overtime code: the app reads and writes these columns.
-- Safe to run more than once. Adds columns only; all are written by the server (no client grants).
--
-- Flow: after the role starts, the contractor submits hours (hourly) or marks the job complete (flat).
-- The organizer has HOURS_REVIEW_WINDOW_HOURS to approve, adjust, or report a problem; otherwise the
-- daily job releases pay at the submitted hours (auto_release_at). Hours above what was paid up front
-- are charged to the organizer's saved card, up to overtime_cap_cents of labor, or paid via Checkout.

begin;

alter table public.applications
  -- Contractor's submission
  add column if not exists submitted_hours numeric,
  add column if not exists hours_note text,
  add column if not exists hours_submitted_at timestamptz,
  add column if not exists auto_release_at timestamptz,
  -- Organizer reported a problem (pauses auto-release; FxD decides on /admin)
  add column if not exists hours_flagged_at timestamptz,
  add column if not exists hours_flag_note text,
  -- Saved at funding, for approved overtime
  add column if not exists funding_customer_id text,
  add column if not exists funding_payment_method_id text,
  add column if not exists overtime_cap_cents integer not null default 0,
  -- The overtime charge, once made
  add column if not exists overtime_payment_intent_id text,
  add column if not exists overtime_charge_id text,
  add column if not exists overtime_labor_cents integer not null default 0,
  add column if not exists overtime_fee_cents integer not null default 0,
  -- How pay was released: 'organizer', 'auto' or 'admin'
  add column if not exists released_by text;

-- Finds submissions due for auto-release (used by the daily job)
create index if not exists applications_auto_release_idx
  on public.applications (auto_release_at)
  where funding_status = 'funded' and hours_flagged_at is null;

commit;

-- Check:
-- select column_name from information_schema.columns
--  where table_name = 'applications' and column_name in ('submitted_hours', 'auto_release_at', 'overtime_charge_id');
