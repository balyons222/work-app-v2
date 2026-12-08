-- Late-cancel grace period: record when a contractor was hired (when the organizer's payment succeeded).
-- Cancelling within LATE_CANCEL_GRACE_HOURS of hiring never pays the late-cancellation fee.
-- Existing rows stay null: they were hired before this change and get no grace period.

alter table public.applications add column if not exists hired_at timestamptz;
