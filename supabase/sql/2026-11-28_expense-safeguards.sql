-- EXPENSE SAFEGUARDS: allowance cap, FxD-approved cap increases, IRS mileage rates
-- Run AFTER 2026-11-28_expense-reimbursements.sql and BEFORE deploying this code. Safe to run more than once.
--
-- Why: without limits, pay could be disguised as "expenses" to avoid the platform fee.
--   * A role's expense allowance is capped at the greater of $150 or 50% of its estimated labor,
--     unless FxD approved a higher amount for that role (expense_cap_requests).
--   * Mileage is claimed as miles x the IRS business rate in effect on the day driven (mileage_rates).
-- Keep $150 / 50% in sync with EXPENSE_CAP_MIN_USD / EXPENSE_CAP_LABOR_SHARE in src/config/expenses.ts.

begin;

-- 1. IRS business mileage rates (admins add a row when the IRS changes the rate)
create table if not exists public.mileage_rates (
  effective_date  date primary key,
  cents_per_mile  numeric(6,2) not null check (cents_per_mile > 0 and cents_per_mile < 1000),
  source          text,
  created_at      timestamptz not null default now()
);
alter table public.mileage_rates enable row level security;
revoke all on public.mileage_rates from anon, authenticated;
grant select on public.mileage_rates to anon, authenticated;
drop policy if exists "Mileage rates are public" on public.mileage_rates;
create policy "Mileage rates are public" on public.mileage_rates for select using (true);

insert into public.mileage_rates (effective_date, cents_per_mile, source) values
  ('2026-01-01', 72.5, 'IRS Notice 2026-10'),
  ('2026-07-01', 76.0, 'IRS Announcement 2026-11')
on conflict (effective_date) do nothing;

-- 2. Mileage details and the date of each expense
alter table public.expenses add column if not exists expense_date date;
alter table public.expenses add column if not exists miles numeric(8,1);
alter table public.expenses add column if not exists mileage_rate_cents numeric(6,2);

-- 3. Organizer requests for a higher allowance on one role; FxD approves or denies (server only)
create table if not exists public.expense_cap_requests (
  id                   uuid primary key default gen_random_uuid(),
  job_id               uuid not null references public.jobs(id) on delete cascade,
  organizer_id         uuid references public.profiles(id) on delete set null,
  requested_allowance  numeric(10,2) not null check (requested_allowance > 0 and requested_allowance <= 5000),
  reason               text not null,
  status               text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  admin_note           text,
  created_at           timestamptz not null default now(),
  decided_at           timestamptz
);
create index if not exists expense_cap_requests_job_id_idx on public.expense_cap_requests (job_id);
create index if not exists expense_cap_requests_status_idx on public.expense_cap_requests (status);

alter table public.expense_cap_requests enable row level security;
revoke all on public.expense_cap_requests from anon, authenticated;
grant select on public.expense_cap_requests to authenticated;
drop policy if exists "Organizers read own cap requests" on public.expense_cap_requests;
create policy "Organizers read own cap requests" on public.expense_cap_requests
  for select to authenticated using (auth.uid() = organizer_id);

-- 4. Enforce the cap on every insert/update of a role (also when pay is lowered later)
create or replace function public.enforce_expense_allowance_cap()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  labor numeric;
  default_cap numeric;
  approved_cap numeric;
begin
  if coalesce(new.expense_allowance, 0) <= 0 then
    return new;
  end if;

  labor := coalesce(new.rate, 0) * case when new.rate_type = 'hourly' then coalesce(new.estimated_hours, 0) else 1 end;
  default_cap := greatest(150, round(labor * 0.5, 2));

  select max(requested_allowance) into approved_cap
    from public.expense_cap_requests
   where job_id = new.id and status = 'approved';

  if new.expense_allowance > greatest(default_cap, coalesce(approved_cap, 0)) then
    raise exception 'EXPENSE_ALLOWANCE_CAP: allowance % is over this role''s limit of %', new.expense_allowance, greatest(default_cap, coalesce(approved_cap, 0));
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_expense_allowance_cap() from public, anon, authenticated;

drop trigger if exists jobs_expense_allowance_cap on public.jobs;
create trigger jobs_expense_allowance_cap
  before insert or update of expense_allowance, rate, rate_type, estimated_hours on public.jobs
  for each row execute function public.enforce_expense_allowance_cap();

commit;

-- VERIFY (run separately):
-- select * from public.mileage_rates order by effective_date;
-- select tgname from pg_trigger where tgrelid = 'public.jobs'::regclass and tgname = 'jobs_expense_allowance_cap';
