// Server only: remind people when a funded role is over and nobody has submitted hours (daily job).
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { alertAdmins } from '@/src/utils/alertAdmins'
import { HOURS_REMINDER_MAX_AGE_DAYS, HOURS_REMINDER_SCHEDULE, hoursOpenAt } from '@/src/config/hours'
import { logAudit } from '@/src/utils/audit'

type Admin = ReturnType<typeof createAdminClient>
const DAY = 24 * 3600_000

export async function sendHoursReminders(admin: Admin, now = new Date()) {
  const { data, error } = await admin.from('applications')
    .select('id, applicant_id, hours_reminders_sent, jobs ( title, rate_type, start_date, end_date, organizer_id, event_id, events ( title, event_date ) )')
    .eq('status', 'approved')
    .eq('funding_status', 'funded')
    .or('payment_status.is.null,payment_status.neq.paid')
    .is('hours_submitted_at', null)
    .is('hours_flagged_at', null)
    .lt('hours_reminders_sent', HOURS_REMINDER_SCHEDULE.length)
    .limit(500)
  if (error) {
    console.error('[hours-reminders] query failed:', error.message)
    return [{ id: 'query', ok: false, error: error.message }]
  }

  const results: { id: string; ok: boolean; error?: string }[] = []
  for (const row of (data || []) as any[]) {
    const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs
    const opens = job && hoursOpenAt(job)
    if (!opens || opens > now) continue
    const ageDays = (now.getTime() - opens.getTime()) / DAY
    if (row.hours_reminders_sent === 0 && ageDays > HOURS_REMINDER_MAX_AGE_DAYS) continue

    // Only the next step that's due; a missed day doesn't send several at once
    const sent: number = row.hours_reminders_sent
    const step = HOURS_REMINDER_SCHEDULE[sent]
    if (!step || ageDays < step.afterDays) continue

    // Claim the step so an overlapping run can't send it twice
    const { data: claimed, error: claimErr } = await admin.from('applications')
      .update({ hours_reminders_sent: sent + 1, hours_last_reminded_at: now.toISOString() })
      .eq('id', row.id).eq('hours_reminders_sent', sent).select('id')
    if (claimErr || !claimed?.length) {
      if (claimErr) results.push({ id: row.id, ok: false, error: claimErr.message })
      continue
    }

    try {
      const hourly = job.rate_type === 'hourly'
      const eventTitle = (Array.isArray(job.events) ? job.events[0] : job.events)?.title || 'the event'
      const eventLink = job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard'
      const what = hourly ? 'submit your hours' : 'mark the job complete'

      if (step.to === 'contractor') {
        await deliverNotice(admin, {
          userId: row.applicant_id,
          title: sent === 0 ? `Job over? ${hourly ? 'Submit your hours' : 'Mark it complete'}` : `Reminder: ${what} to get paid`,
          message: `"${job.title}" at ${eventTitle} is over. ${what[0].toUpperCase() + what.slice(1)} from your dashboard so the organizer can review it. Your pay is released after they approve, or automatically if they don't respond.`,
          subject: sent === 0 ? `Get paid for ${job.title}: ${what}` : `Reminder: ${what} for ${job.title}`,
          link: '/dashboard', cta: hourly ? 'Submit hours' : 'Mark complete', type: 'info',
        })
      } else if (step.to === 'organizer') {
        const { data: c } = await admin.from('profiles').select('full_name').eq('id', row.applicant_id).maybeSingle()
        const name = c?.full_name || 'Your contractor'
        await deliverNotice(admin, {
          userId: job.organizer_id,
          title: `${name} hasn't ${hourly ? 'submitted hours' : 'marked the job complete'}`,
          message: `"${job.title}" at ${eventTitle} is over, but ${name} hasn't ${hourly ? 'submitted their hours' : 'marked it complete'} yet. We've reminded them. You can also ${hourly ? 'log the hours and ' : ''}release their pay yourself from the event page.`,
          subject: `Pay for ${job.title} is still waiting`,
          link: eventLink, cta: 'Open event', type: 'info',
        })
      } else {
        await alertAdmins('Pay still held: no hours submitted', `"${job.title}" at ${eventTitle} ended ${Math.floor(ageDays)} days ago. Nobody has submitted hours or released pay, and both sides have been reminded.`, [
          ['Application', row.id],
        ])
      }
      results.push({ id: row.id, ok: true })
      await logAudit(admin, { event: 'hours_reminder_sent', actor: { type: 'system' }, applicationId: row.id,
        details: { step: sent + 1, to: step.to, days_after_role_ended: Math.floor(ageDays) } })
    } catch (err: any) {
      console.error('[hours-reminders] failed', row.id, err?.message)
      results.push({ id: row.id, ok: false, error: err?.message || 'unknown error' })
    }
  }
  return results
}
