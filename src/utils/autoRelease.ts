// Server only: release pay for submissions whose organizer review window has passed (daily job).
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { alertAdmins } from '@/src/utils/alertAdmins'
import { PayoutError, releasePayout } from '@/src/utils/releasePayout'
import { logAudit } from '@/src/utils/audit'

type Admin = ReturnType<typeof createAdminClient>

export async function releaseDueSubmissions(admin: Admin, now = new Date()) {
  const { data } = await admin.from('applications')
    .select('id, jobs ( title, organizer_id, event_id )')
    .eq('funding_status', 'funded')
    .is('hours_flagged_at', null)
    .not('hours_submitted_at', 'is', null)
    .lte('auto_release_at', now.toISOString())
    .limit(50)

  const results: { id: string; ok: boolean; error?: string }[] = []
  for (const row of (data || []) as any[]) {
    try {
      await releasePayout(admin, { applicationId: row.id, actor: { kind: 'auto' } })
      results.push({ id: row.id, ok: true })
    } catch (err: any) {
      const message = err?.message || 'unknown error'
      console.error('[auto-release] failed', row.id, message)
      results.push({ id: row.id, ok: false, error: message })
      await logAudit(admin, { event: 'auto_release_blocked', actor: { type: 'system' }, applicationId: row.id,
        details: { code: err instanceof PayoutError ? err.code ?? null : null, message: String(message).slice(0, 300) } })
      // Things only the organizer can fix (extra hours to pay, expenses to decide): remind them, and tell FxD
      if (err instanceof PayoutError && (err.code === 'OVERTIME_PAYMENT_NEEDED' || err.code === 'EXPENSES_PENDING')) {
        const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs
        if (job?.organizer_id) {
          await deliverNotice(admin, {
            userId: job.organizer_id,
            title: 'Action needed to release pay',
            message: `Pay for "${job.title}" is due to be released automatically, but it can't be until you act: ${message}`,
            link: job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard', cta: 'Open event', type: 'info',
          })
        }
        await alertAdmins('Auto-release blocked', `Pay for "${job?.title || row.id}" couldn't be released automatically: ${message}`, [['Application', row.id]])
      }
    }
  }
  return results
}
