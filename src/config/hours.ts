// Hours submission, auto-release and overtime. Shared by the UI, the API routes and the Terms.

// After a contractor submits hours (or marks a flat-rate job complete), the organizer has this long to
// approve, adjust or report a problem. Otherwise pay is released at the submitted hours.
export const HOURS_REVIEW_WINDOW_HOURS = 48

// At checkout the organizer authorizes FxD to charge their saved card for approved hours beyond the
// estimate, up to this share of the estimated labor (plus the same platform fee rate).
// Anything above the cap needs a new, separate payment from the organizer.
export const OVERTIME_CAP_RATE = 0.25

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
