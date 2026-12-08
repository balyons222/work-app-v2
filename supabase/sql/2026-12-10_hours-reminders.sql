-- Reminders when a funded role has ended and nobody has submitted hours (daily job).
-- hours_reminders_sent counts the steps already sent (see HOURS_REMINDER_SCHEDULE in src/config/hours.ts).

alter table public.applications add column if not exists hours_reminders_sent int not null default 0;
alter table public.applications add column if not exists hours_last_reminded_at timestamptz;
