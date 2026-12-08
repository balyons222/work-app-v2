// Hours submission, auto-release and overtime. Shared by the UI, the API routes and the Terms.

// After a contractor submits hours (or marks a flat-rate job complete), the organizer has this long to
// approve, adjust or report a problem. Otherwise pay is released at the submitted hours.
export const HOURS_REVIEW_WINDOW_HOURS = 48

// At checkout the organizer authorizes FxD to charge their saved card for approved hours beyond the
// estimate, up to this share of the estimated labor (plus the same platform fee rate).
// Anything above the cap needs a new, separate payment from the organizer.
export const OVERTIME_CAP_RATE = 0.25

// Contractors can submit once the role is over: OPEN_HOUR_UTC on the day after its last day
// (end date, else start date, else event date). 08:00 UTC is midnight Pacific / 3am Eastern.
const OPEN_HOUR_UTC = 8

export function hoursOpenAt(job: { end_date?: string | null; start_date?: string | null; events?: any }): Date | null {
  const ev = Array.isArray(job.events) ? job.events[0] : job.events
  const date = job.end_date || job.start_date || ev?.event_date
  if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date)) return null
  const [y, m, d] = date.slice(0, 10).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + 1, OPEN_HOUR_UTC))
}

// When nobody has submitted, the daily job sends these in order, each once, counted in days from
// hoursOpenAt. Bookings that opened more than HOURS_REMINDER_MAX_AGE_DAYS ago get no reminders
// (older bookings from before this feature).
export const HOURS_REMINDER_SCHEDULE: { afterDays: number; to: 'contractor' | 'organizer' | 'admin' }[] = [
  { afterDays: 0, to: 'contractor' },
  { afterDays: 2, to: 'contractor' },
  { afterDays: 4, to: 'organizer' },
  { afterDays: 14, to: 'admin' },
]
export const HOURS_REMINDER_MAX_AGE_DAYS = 30

// Sanity limit on a single submission
export const MAX_SUBMITTED_HOURS = 200

export const overtimeCapCents = (rateType: string | null | undefined, laborCents: number) =>
  rateType === 'hourly' ? Math.round(laborCents * OVERTIME_CAP_RATE) : 0

export const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`

/** Shown above the Pay button in Stripe Checkout (the organizer's authorization). */
export function checkoutConsentText(rateType: string | null | undefined, laborCents: number) {
  const cap = overtimeCapCents(rateType, laborCents)
  const base = 'By paying, you agree to the FxD Events Terms, including the cancellation policy.'
  if (cap <= 0) return base
  return `${base} You also authorize FxD Events to save this card and charge it after the event for approved hours beyond the estimate, up to ${usd(cap)} of labor plus the platform fee on it. Hours are approved when you approve them, or automatically if you don't respond within ${HOURS_REVIEW_WINDOW_HOURS} hours of the contractor submitting them.`
}
