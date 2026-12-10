import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { CancelError, computeBreakdown, loadApplication, settleCancellation } from '@/src/utils/cancellation'
import { CANCEL_REASONS, DISPUTE_WINDOW_HOURS, cancelReasonLabel, hasRoleStarted, roleStart, type CancelReason } from '@/src/config/cancellation'
import { logAudit, requestContext } from '@/src/utils/audit'

/**
 * Organizer cancels a funded (not yet released) role.
 *   action 'preview'  -> the refund breakdown for a reason, nothing changes
 *   action 'cancel'   -> no_show: opens the contractor's dispute window; other reasons: refund now
 *   action 'finish'   -> settle a no-show report whose dispute window has passed
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new CancelError('Unauthorized', 401)

    const body = await req.json().catch(() => ({}))
    const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
    const action = body.action as 'preview' | 'cancel' | 'finish'
    const reason = body.reason as CancelReason
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : ''
    if (!applicationId || !['preview', 'cancel', 'finish'].includes(action)) throw new CancelError('Invalid request')

    const admin = createAdminClient()
    const { app, job, eventTitle } = await loadApplication(admin, applicationId)
    if (job.organizer_id !== user.id) throw new CancelError('Forbidden. You do not own this role.', 403)
    if (app.payment_status === 'paid') throw new CancelError('This contractor has already been paid.')

    // Finish a no-show refund after the dispute window
    if (action === 'finish') {
      if (app.funding_status !== 'no_show_reported') throw new CancelError('There’s no no-show refund waiting on this role.')
      if (new Date(app.dispute_deadline) > new Date()) throw new CancelError('The contractor can still dispute this. The refund unlocks when the window closes.')
      const { breakdown, refundOk } = await settleCancellation(admin, { applicationId, settlement: 'no_show', from: ['no_show_reported'] })
      return NextResponse.json({ success: true, breakdown, refundOk })
    }

    if (!CANCEL_REASONS.some(r => r.value === reason)) throw new CancelError('Choose a reason.')
    if (app.status !== 'approved' || app.funding_status !== 'funded') throw new CancelError('Only hired roles with a payment held can be cancelled.')

    const noShow = reason === 'no_show'
    if (noShow) {
      const start = roleStart(job)
      if (start && new Date() < start) throw new CancelError('You can report a no-show once the role’s start date arrives. To cancel before then, choose another reason.')
    } else if (hasRoleStarted(job)) {
      throw new CancelError('This role has already started, so it can’t be cancelled here. If the contractor didn’t show up, report a no-show. Otherwise, contact support.')
    }

    const breakdown = await computeBreakdown(admin, app, job, noShow ? 'no_show' : 'organizer')
    if (action === 'preview') return NextResponse.json({ breakdown })

    if (!noShow) {
      const result = await settleCancellation(admin, {
        applicationId, settlement: 'organizer', from: ['funded'],
        extra: { cancel_reason: reason, cancel_note: note || null, cancel_requested_at: new Date().toISOString() },
      })
      await logAudit(admin, { event: 'cancelled', actor: { type: 'user', id: user.id }, applicationId: app.id, jobId: job.id, ctx: requestContext(req),
        details: { reason, note: note || null, late_cancel: breakdown.isLate, late_pay_cents: breakdown.latePayCents, grace_ends_at: breakdown.graceEndsAt, refund_cents: breakdown.refundCents, fee_kept_cents: breakdown.feeKeptCents } })
      return NextResponse.json({ success: true, ...result })
    }

    // No-show: hold the refund while the contractor can dispute
    const deadline = new Date(Date.now() + DISPUTE_WINDOW_HOURS * 3600_000)
    const { data: updated, error } = await admin.from('applications').update({
      funding_status: 'no_show_reported',
      cancel_reason: 'no_show',
      cancel_note: note || null,
      cancel_requested_at: new Date().toISOString(),
      dispute_deadline: deadline.toISOString(),
      disputed_at: null, dispute_note: null, cancel_resolution: null, cancel_resolved_at: null,
    }).eq('id', app.id).eq('funding_status', 'funded').select('id')
    if (error) throw new Error(error.message)
    if (!updated || updated.length === 0) throw new CancelError('This role changed while you were working. Refresh the page.', 409)
    await logAudit(admin, { event: 'no_show_reported', actor: { type: 'user', id: user.id }, applicationId: app.id, jobId: job.id, ctx: requestContext(req),
      details: { note: note || null, dispute_deadline: deadline.toISOString(), refund_if_undisputed_cents: breakdown.refundCents } })

    const deadlineText = deadline.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET'
    await deliverNotice(admin, {
      userId: app.applicant_id,
      title: 'You were reported as a no-show',
      message: `The organizer of ${eventTitle} reported that you didn't show up for "${job.title}". If that's wrong, dispute it from your dashboard by ${deadlineText}. Otherwise the organizer's payment will be refunded.`,
      subject: `Action needed: no-show reported for ${job.title}`,
      details: [['Role', job.title], ['Event', eventTitle], ['Dispute by', deadlineText], ...(note ? [['Organizer’s note', note] as [string, string]] : [])],
      link: '/dashboard', cta: 'Review and respond', type: 'info',
    })

    return NextResponse.json({ success: true, deadline: deadline.toISOString(), reason: cancelReasonLabel(reason) })
  } catch (err: any) {
    if (err instanceof CancelError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[cancel] error:', err?.message)
    return NextResponse.json({ error: 'Something went wrong. Refresh the page to see the role’s current status, and contact support if it doesn’t look right.' }, { status: 500 })
  }
}
