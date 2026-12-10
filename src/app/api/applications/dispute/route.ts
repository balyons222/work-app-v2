import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { alertAdmins } from '@/src/utils/alertAdmins'
import { CancelError, loadApplication } from '@/src/utils/cancellation'
import { logAudit, requestContext } from '@/src/utils/audit'

/** Contractor disputes a no-show report before the window closes. FxD then decides on /admin. */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new CancelError('Unauthorized', 401)

    const body = await req.json().catch(() => ({}))
    const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : ''
    if (note.length < 10) throw new CancelError('Tell us what happened (for example, when you arrived and who you checked in with).')

    const admin = createAdminClient()
    const { app, job, eventTitle } = await loadApplication(admin, applicationId)
    if (app.applicant_id !== user.id) throw new CancelError('Forbidden', 403)
    if (app.funding_status !== 'no_show_reported') throw new CancelError('There’s no no-show report to dispute on this job.')
    if (new Date(app.dispute_deadline) <= new Date()) throw new CancelError('The dispute window for this job has closed. Contact support if you need help.')

    const { data: updated, error } = await admin.from('applications').update({
      funding_status: 'disputed',
      disputed_at: new Date().toISOString(),
      dispute_note: note,
    }).eq('id', app.id).eq('funding_status', 'no_show_reported').select('id')
    if (error) throw new Error(error.message)
    if (!updated || updated.length === 0) throw new CancelError('This job changed while you were writing. Refresh the page.', 409)
    await logAudit(admin, { event: 'no_show_disputed', actor: { type: 'user', id: user.id }, applicationId: app.id, jobId: job.id, ctx: requestContext(req),
      details: { note, organizer_note: app.cancel_note ?? null, dispute_deadline: app.dispute_deadline } })

    const { data: people } = await admin.from('profiles').select('id, full_name, company_name').in('id', [app.applicant_id, job.organizer_id])
    const name = (id: string) => { const p = people?.find(x => x.id === id); return p?.company_name || p?.full_name || 'Unknown' }

    await alertAdmins('No-show disputed: decide on /admin', `${name(app.applicant_id)} disputed a no-show report for "${job.title}" at ${eventTitle}. The payment stays held until you decide.`, [
      ['Organizer', name(job.organizer_id)],
      ['Organizer’s note', app.cancel_note || '(none)'],
      ['Contractor’s response', note],
    ])
    await deliverNotice(admin, {
      userId: job.organizer_id,
      title: 'No-show report disputed',
      message: `The contractor for "${job.title}" at ${eventTitle} says they did show up. FxD will review both sides and follow up. The payment stays held until then.`,
      details: [['Contractor’s response', note]],
      link: job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard', cta: 'View event', type: 'info',
    })

    return NextResponse.json({ success: true })
  } catch (err: any) {
    if (err instanceof CancelError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[dispute] error:', err?.message)
    return NextResponse.json({ error: 'Could not send your dispute. Please try again.' }, { status: 500 })
  }
}
