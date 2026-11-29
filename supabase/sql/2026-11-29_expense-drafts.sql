-- EXPENSE DRAFTS: contractors add expenses as drafts, then submit them together (one notification)
-- Run this BEFORE deploying the feat/expense-batch-submit code. Safe to run more than once.
--
-- How it works:
--   * New expenses are saved as 'draft'. Only the contractor can see a draft; the organizer isn't told.
--   * "Submit for approval" moves all of a hire's drafts to 'submitted' at once and sends ONE notice.
--   * Drafts count against the allowance, so "remaining" stays right.
--   * Drafts don't block Release Pay. Drafts still unsent when pay is released are deleted.
-- The column default stays 'submitted' so code that's still live while this runs keeps working.

begin;

-- 1. Allow the 'draft' status
alter table public.expenses drop constraint if exists expenses_status_check;
alter table public.expenses add constraint expenses_status_check
  check (status in ('draft', 'submitted', 'approved', 'rejected'));

-- 2. When the contractor sent it for approval
alter table public.expenses add column if not exists submitted_at timestamptz;
update public.expenses set submitted_at = created_at where submitted_at is null and status <> 'draft';

-- 3. Organizers can't see drafts; contractors see all of their own
drop policy if exists "Expense parties can read" on public.expenses;
create policy "Expense parties can read" on public.expenses
  for select to authenticated
  using (auth.uid() = contractor_id or (auth.uid() = organizer_id and status <> 'draft'));

commit;

-- VERIFY (run separately):
-- select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.expenses'::regclass and contype = 'c';
-- select column_name from information_schema.columns where table_name = 'expenses' and column_name = 'submitted_at';
