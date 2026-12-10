import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { CancelError, loadApplication, settleCancellation } from '@/src/utils/cancellation'
import { logAudit, requestContext } from '@/src/utils/audit'

/**
 * FxD decides a disputed no-show.
 *   decision 'refund'  -> the no-show stands: full refund to the organizer
 *   decision 'dismiss' -> the contractor showed up: payment goes back to held, organizer releases as usual
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user || !isAdminEmail(user.email)) throw new CancelError('Forbidden', 403)

    const body = await req.json().catch(() => ({}))
    const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
    const decision = body.decision as 'refund' | 'dismiss'
    if (!applicationId || !['refund', 'dismiss'].includes(decision)) throw new CancelError('Invalid request')

    const admin = createAdminClient()
    if (decision === 'refund') {
      const result = await settleCancellation(admin, { applicationId, settlement: 'no_show', from: ['disputed', 'no_show_reported'] })
      await logAudit(admin, { event: 'no_show_decided', actor: { type: 'admin', id: user.id }, applicationId, ctx: requestContext(req), details: { decision: 'refund' } })
      return NextResponse.json({ success: true, ...result })
    }

    const { app, job, eventTitle } = await loadApplication(admin, applicationId)
    const { data: updated, error } = await admin.from('applications').update({
      funding_status: 'funded',
      cancel_resolution: 'dismissed',
      cancel_resolved_at: new Date().toISOString(),
    }).eq('id', app.id).in('funding_status', ['disputed', 'no_show_reported']).select('id')
    if (error) throw new Error(error.message)
    if (!updated || updated.length === 0) throw new CancelError('This dispute was already decided. Refresh the page.', 409)
    await logAudit(admin, { event: 'no_show_decided', actor: { type: 'admin', id: user.id }, applicationId: app.id, jobId: job.id, ctx: requestContext(req), details: { decision: 'dismissed' } })

    const link = job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard'
    await deliverNotice(admin, {
      userId: job.organizer_id,
      title: 'No-show report closed',
      message: `After reviewing both sides, FxD found the contractor did work "${job.title}" at ${eventTitle}. The payment is held again: log their hours if needed and release their pay.`,
      link, cta: 'View event', type: 'info',
    })
    await deliverNotice(admin, {
      userId: app.applicant_id,
      title: 'Your dispute was upheld',
      message: `FxD reviewed the no-show report for "${job.title}" at ${eventTitle} and closed it in your favor. Your payment is held again until the organizer releases it.`,
      link: '/dashboard', cta: 'Open dashboard', type: 'success',
    })
    return NextResponse.json({ success: true })
  } catch (err: any) {
    if (err instanceof CancelError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[admin no-show] error:', err?.message)
    return NextResponse.json({ error: 'Something went wrong. Refresh to see the current status.' }, { status: 500 })
  }
}
