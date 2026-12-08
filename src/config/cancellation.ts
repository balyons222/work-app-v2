// Cancel & refund policy for funded roles. Shared by the cancel dialog, the API routes and the Terms.
//
// - Contractor no-show: everything is refunded (platform fee included), after a dispute window.
// - Organizer cancels (or the event is cancelled): labor and expense allowance are refunded;
//   the platform fee and any expense processing charge are kept.
// - Organizer cancels late (within LATE_CANCEL_WINDOW_HOURS of the role's start): the contractor
//   is also paid LATE_CANCEL_PAY_RATE of the funded labor, out of the organizer's refund,
//   unless they cancel within LATE_CANCEL_GRACE_HOURS of hiring (covers mistakes on short-notice hires).
// - Approved expense reimbursements are always paid to the contractor.

export const DISPUTE_WINDOW_HOURS = 48
export const LATE_CANCEL_WINDOW_HOURS = 48
export const LATE_CANCEL_PAY_RATE = 0.25
export const LATE_CANCEL_GRACE_HOURS = 2

export type CancelReason = 'no_show' | 'event_cancelled' | 'organizer_cancelled'

export const CANCEL_REASONS: { value: CancelReason; label: string; help: string }[] = [
  {
    value: 'no_show',
    label: 'The contractor didn’t show up',
    help: `Full refund, including the platform fee. The contractor has ${DISPUTE_WINDOW_HOURS} hours to dispute before the refund is sent.`,
  },
  {
    value: 'event_cancelled',
    label: 'The event was cancelled',
    help: 'Labor and expense allowance are refunded now. The platform fee isn’t refunded.',
  },
  {
    value: 'organizer_cancelled',
    label: 'I no longer need this contractor',
    help: 'Labor and expense allowance are refunded now. The platform fee isn’t refunded.',
  },
]

export const cancelReasonLabel = (r: string | null | undefined) =>
  CANCEL_REASONS.find(c => c.value === r)?.label ?? 'Cancelled'

export const isNoShow = (r: string | null | undefined) => r === 'no_show'

const pct = (r: number) => `${Math.round(r * 100)}%`
export const LATE_CANCEL_SUMMARY =
  `Cancelling within ${LATE_CANCEL_WINDOW_HOURS} hours of the start date pays the contractor ${pct(LATE_CANCEL_PAY_RATE)} of the labor for the lost booking, `
  + `unless you cancel within ${LATE_CANCEL_GRACE_HOURS} hours of hiring them.`

/**
 * When the role starts, as a UTC instant. Uses the role's start date (and start time if one is set),
 * falling back to the event date. Dates have no time zone, so they're read as UTC midnight, which is
 * the evening before in US time zones: the late-cancel window opens a few hours early, in the
 * contractor's favor.
 */
export function roleStart(job: { start_date?: string | null; start_time?: string | null; events?: any }): Date | null {
  const ev = Array.isArray(job.events) ? job.events[0] : job.events
  const date = job.start_date || ev?.event_date
  if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date)) return null
  const [y, m, d] = date.slice(0, 10).split('-').map(Number)
  let h = 0, min = 0
  const t = (job.start_time || '').match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i)
  if (t) {
    h = Number(t[1]) % 24
    min = Number(t[2])
    if (t[3]?.toLowerCase() === 'pm' && h < 12) h += 12
    if (t[3]?.toLowerCase() === 'am' && h === 12) h = 0
  }
  return new Date(Date.UTC(y, m - 1, d, h, min))
}

/** Organizer cancellations are only allowed before the role starts (the end of the start date when no time is set). */
export function hasRoleStarted(job: Parameters<typeof roleStart>[0], now = new Date()) {
  const start = roleStart(job)
  if (!start) return false
  const cutoff = job.start_time ? start : new Date(start.getTime() + 24 * 3600_000)
  return now >= cutoff
}

/** When the free-cancellation grace period after hiring ends, or null if the hire time isn't known. */
export function graceEndsAt(hiredAt: string | null | undefined): Date | null {
  if (!hiredAt) return null
  const t = new Date(hiredAt).getTime()
  return Number.isNaN(t) ? null : new Date(t + LATE_CANCEL_GRACE_HOURS * 3600_000)
}

export function isInGracePeriod(hiredAt: string | null | undefined, now = new Date()) {
  const ends = graceEndsAt(hiredAt)
  return !!ends && now < ends
}

/** Inside the late-cancel window before the start, and past the grace period after hiring. */
export function isLateCancel(job: Parameters<typeof roleStart>[0], now = new Date(), hiredAt?: string | null) {
  const start = roleStart(job)
  if (!start || now.getTime() < start.getTime() - LATE_CANCEL_WINDOW_HOURS * 3600_000) return false
  return !isInGracePeriod(hiredAt, now)
}
