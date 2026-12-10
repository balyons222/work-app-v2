import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { alertAdmins } from '@/src/utils/alertAdmins'
import { HOURS_REVIEW_WINDOW_HOURS, MAX_SUBMITTED_HOURS, hoursOpenAt } from '@/src/config/hours'
import { logAudit, requestContext } from '@/src/utils/audit'

class HoursError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

const fmtET = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET'

/**
 *   action 'submit' (contractor): submit hours (hourly) or mark the job complete (flat-rate).
 *                                 Starts the organizer's review window; pay auto-releases when it ends.
 *   action 'flag'   (organizer):  report a problem with the submission. Pauses auto-release; FxD decides.
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new HoursError('Unauthorized', 401)

    const body = await req.json().catch(() => ({}))
    const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
    const action = body.action
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : ''

    const admin = createAdminClient()
    const { data } = await admin.from('applications')
      .select('id, applicant_id, status, funding_status, payment_status, submitted_hours, hours_submitted_at, hours_flagged_at, jobs ( id, title, rate, rate_type, estimated_hours, start_date, start_time, end_date, organizer_id, event_id, events ( title, event_date ) )')
      .eq('id', applicationId).maybeSingle()
    const app = data as any
    const job = Array.isArray(app?.jobs) ? app.jobs[0] : app?.jobs
    if (!app || !job) throw new HoursError('Job not found', 404)
    const eventTitle = (Array.isArray(job.events) ? job.events[0] : job.events)?.title || 'the event'
    const eventLink = job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard'
    if (app.status !== 'approved' || app.funding_status !== 'funded' || app.payment_status === 'paid') {
      throw new HoursError('This job isn’t waiting on hours.')
    }

    if (action === 'submit') {
      if (app.applicant_id !== user.id) throw new HoursError('Forbidden', 403)
      if (app.hours_flagged_at) throw new HoursError('The organizer reported a problem with your submission. FxD is reviewing it and will contact you.')
      const opens = hoursOpenAt(job)
      if (opens && new Date() < opens) throw new HoursError(`You can submit once the job is over (from ${fmtET(opens)}).`)

      const hourly = job.rate_type === 'hourly'
      let hours: number | null = null
      if (hourly) {
        hours = Math.round(Number(body.hours) * 100) / 100
        if (!Number.isFinite(hours) || hours <= 0) throw new HoursError('Enter the hours you worked.')
        if (hours > MAX_SUBMITTED_HOURS) throw new HoursError(`Hours can’t be more than ${MAX_SUBMITTED_HOURS}.`)
      }
      const deadline = new Date(Date.now() + HOURS_REVIEW_WINDOW_HOURS * 3600_000)
      const { data: updated, error } = await admin.from('applications').update({
        submitted_hours: hours,
        hours_note: note || null,
        hours_submitted_at: new Date().toISOString(),
        auto_release_at: deadline.toISOString(),
      }).eq('id', app.id).eq('funding_status', 'funded').is('hours_flagged_at', null).select('id')
      if (error) throw new Error(error.message)
      if (!updated || updated.length === 0) throw new HoursError('This job changed while you were working. Refresh the page.', 409)

      const { data: me } = await admin.from('profiles').select('full_name').eq('id', user.id).maybeSingle()
      const over = hourly && hours! > Number(job.estimated_hours || 0)
      await deliverNotice(admin, {
        userId: job.organizer_id,
        title: hourly ? 'Hours submitted: please review' : 'Job marked complete: please review',
        message: `${me?.full_name || 'Your contractor'} ${hourly ? `submitted ${hours} hours` : 'marked the job complete'} for "${job.title}" at ${eventTitle}. Approve or adjust by ${fmtET(deadline)}, or report a problem. If you don't respond, pay is released automatically${hourly ? ' at the submitted hours' : ''}.`,
        subject: `Review ${hourly ? 'hours' : 'completion'} for ${job.title} by ${fmtET(deadline)}`,
        details: [
          ...(hourly ? [['Hours submitted', String(hours)] as [string, string], ['Hours estimated', String(job.estimated_hours ?? '—')] as [string, string]] : []),
          ...(over ? [['Note', 'More than the estimate: the extra will be charged to your saved card when approved.'] as [string, string]] : []),
          ...(note ? [['Contractor’s note', note] as [string, string]] : []),
        ],
        link: eventLink, cta: 'Review now', type: 'info',
      })
      await logAudit(admin, {
        event: 'hours_submitted', actor: { type: 'user', id: user.id }, applicationId: app.id, jobId: job.id, ctx: requestContext(req),
        details: {
          rate_type: job.rate_type, hours, estimated_hours: job.estimated_hours ?? null, note: note || null,
          review_deadline: deadline.toISOString(), organizer_notified: true,
          replaces: app.hours_submitted_at ? { hours: app.submitted_hours, submitted_at: app.hours_submitted_at } : null,
        },
      })
      return NextResponse.json({ success: true, autoReleaseAt: deadline.toISOString() })
    }

    if (action === 'flag') {
      if (job.organizer_id !== user.id) throw new HoursError('Forbidden', 403)
      if (!app.hours_submitted_at) throw new HoursError('Nothing has been submitted yet.')
      if (note.length < 10) throw new HoursError('Tell us what’s wrong (for example, the hours you recorded).')
      const { data: updated, error } = await admin.from('applications').update({
        hours_flagged_at: new Date().toISOString(),
        hours_flag_note: note,
      }).eq('id', app.id).eq('funding_status', 'funded').is('hours_flagged_at', null).select('id')
      if (error) throw new Error(error.message)
      if (!updated || updated.length === 0) throw new HoursError('A problem was already reported. Refresh the page.', 409)

      const { data: people } = await admin.from('profiles').select('id, full_name, company_name').in('id', [app.applicant_id, job.organizer_id])
      const name = (id: string) => { const p = people?.find(x => x.id === id); return p?.company_name || p?.full_name || 'Unknown' }
      await alertAdmins('Hours disputed: decide on /admin', `${name(job.organizer_id)} reported a problem with ${name(app.applicant_id)}'s submission for "${job.title}" at ${eventTitle}. Auto-release is paused until you decide.`, [
        ['Submitted', job.rate_type === 'hourly' ? `${app.submitted_hours} hours` : 'Job complete'],
        ['Organizer’s note', note],
      ])
      await deliverNotice(admin, {
        userId: app.applicant_id,
        title: 'The organizer questioned your submission',
        message: `The organizer reported a problem with your ${job.rate_type === 'hourly' ? 'hours' : 'completion'} for "${job.title}" at ${eventTitle}. FxD will review it and contact you. Your pay stays held until then.`,
        details: [['Organizer’s note', note]],
        link: '/dashboard', cta: 'Open dashboard', type: 'info',
      })
      await logAudit(admin, { event: 'hours_flagged', actor: { type: 'user', id: user.id }, applicationId: app.id, jobId: job.id, ctx: requestContext(req),
        details: { note, submitted_hours: app.submitted_hours, submitted_at: app.hours_submitted_at } })
      return NextResponse.json({ success: true })
    }

    throw new HoursError('Invalid request')
  } catch (err: any) {
    if (err instanceof HoursError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[hours] error:', err?.message)
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 })
  }
}
