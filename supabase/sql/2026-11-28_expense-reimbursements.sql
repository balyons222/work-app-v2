-- EXPENSE REIMBURSEMENTS (base version, all plans)
-- Run this BEFORE deploying the feat/expense-reimbursements code. Safe to run more than once.
--
-- How it works:
--   * An organizer can give a role an expense allowance (and say which expenses are covered).
--   * The allowance is charged up front with labor when the organizer hires & pays (held like labor).
--   * The contractor submits expenses with receipts; the organizer approves or rejects each one.
--   * On release, approved expenses are paid with the labor; unused allowance is refunded.
-- All expense writes go through /api/expenses (service role). Users can only read their own rows.

begin;

-- 1. Role settings (organizers already edit their own jobs under existing RLS)
alter table public.jobs add column if not exists expense_allowance numeric(10,2) not null default 0;
alter table public.jobs add column if not exists expense_categories text[] not null default '{}';
alter table public.jobs add column if not exists expense_notes text;
do $$ begin
  alter table public.jobs add constraint jobs_expense_allowance_range check (expense_allowance >= 0 and expense_allowance <= 5000);
exception when duplicate_object then null; end $$;

-- 2. What was actually charged for expenses at funding (written by the Stripe webhook only;
--    applications already restrict user writes to status/actual_hours)
alter table public.applications add column if not exists funded_expense_cents integer not null default 0;
alter table public.applications add column if not exists funded_expense_fee_cents integer not null default 0;

-- 3. Ledger: keep reimbursements separate from labor (matters for 1099 reporting)
alter table public.payouts add column if not exists reimbursement_amount numeric(12,2) not null default 0;

-- 4. Expense claims
create table if not exists public.expenses (
  id              uuid primary key default gen_random_uuid(),
  application_id  uuid not null references public.applications(id) on delete cascade,
  job_id          uuid references public.jobs(id) on delete set null,
  contractor_id   uuid references public.profiles(id) on delete set null,
  organizer_id    uuid references public.profiles(id) on delete set null,
  category        text not null,
  amount_cents    integer not null check (amount_cents > 0),
  description     text,
  receipt_path    text,                                   -- object in the private 'receipts' bucket
  status          text not null default 'submitted' check (status in ('submitted', 'approved', 'rejected')),
  approved_cents  integer check (approved_cents is null or approved_cents >= 0),
  organizer_note  text,
  created_at      timestamptz not null default now(),
  decided_at      timestamptz
);
create index if not exists expenses_application_id_idx on public.expenses (application_id);
create index if not exists expenses_organizer_id_idx on public.expenses (organizer_id);
create index if not exists expenses_contractor_id_idx on public.expenses (contractor_id);

alter table public.expenses enable row level security;
revoke all on public.expenses from anon, authenticated;
grant select on public.expenses to authenticated;

drop policy if exists "Expense parties can read" on public.expenses;
create policy "Expense parties can read" on public.expenses
  for select to authenticated
  using (auth.uid() = contractor_id or auth.uid() = organizer_id);

-- 5. Private receipts bucket: contractors upload into their own folder (<user id>/...).
--    Nobody reads directly; the server hands out short-lived signed links to the two parties.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 10485760,
        array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users upload own receipts" on storage.objects;
create policy "Users upload own receipts" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);

commit;

-- VERIFY (run separately):
-- select column_name from information_schema.columns where table_name = 'jobs' and column_name like 'expense%';
-- select column_name from information_schema.columns where table_name = 'applications' and column_name like 'funded_expense%';
-- select id, public, file_size_limit from storage.buckets where id = 'receipts';
