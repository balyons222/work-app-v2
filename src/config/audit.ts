// Evidence log event names and how the evidence page describes them. Safe to import in the browser.

export const AUDIT_EVENTS = {
  checkout_started: 'Organizer opened checkout',
  booking_paid: 'Organizer paid; contractor hired',
  overtime_checkout_started: 'Organizer opened checkout for extra hours',
  overtime_paid: 'Organizer paid for extra hours',
  overtime_charged: 'Extra hours charged to saved card',
  overtime_charge_failed: 'Extra hours charge to saved card failed',
  hours_submitted: 'Contractor submitted hours / completion',
  hours_reminder_sent: 'Reminder sent: no hours submitted',
  hours_flagged: 'Organizer reported a problem with the submission',
  hours_returned: 'FxD returned the submission to the organizer',
  pay_released: 'Pay released',
  payout_failed: 'Payout to contractor failed (Stripe refused the transfer)',
  auto_release_blocked: 'Automatic release blocked',
  cancelled: 'Organizer cancelled the booking',
  no_show_reported: 'Organizer reported a no-show',
  no_show_disputed: 'Contractor disputed the no-show',
  no_show_decided: 'FxD decided the no-show dispute',
  cancellation_settled: 'Cancellation refund and payments sent',
  dispute_opened: 'Card dispute opened',
  dispute_updated: 'Card dispute updated',
  dispute_closed: 'Card dispute closed',
} as const

export type AuditEvent = keyof typeof AUDIT_EVENTS

export const auditLabel = (e: string) => (AUDIT_EVENTS as Record<string, string>)[e] ?? e
