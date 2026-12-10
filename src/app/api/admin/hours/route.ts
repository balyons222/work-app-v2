import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'
import { PayoutError, releasePayout } from '@/src/utils/releasePayout'
import { HOURS_REVIEW_WINDOW_HOURS } from '@/src/config/hours'
import { logAudit, requestContext } from '@/src/utils/audit'

/**
 * FxD decides a disputed submission.
 *   decision 'release' -> release pay at `hours` (hourly) or `amountCents` (flat-rate, optional)
 *   decision 'return'  -> clear the report and hand it back to the organizer (new review window)
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user || !isAdminEmail(user.email)) throw new PayoutError('Forbidden', 403)

    const body = await req.json().catch(() => ({}))
    const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
    if (!applicationId) throw new PayoutError('Invalid request')
    const admin = createAdminClient()

    if (body.decision === 'release') {
      const result = await releasePayout(admin, {
        applicationId,
        actor: { kind: 'admin' },
        hours: body.hours == null || body.hours === '' ? null : Number(body.hours),
        amountCents: body.amountCents == null || body.amountCents === '' ? null : Number(body.amountCents),
        adjustReason: typeof body.note === 'string' ? body.note : 'Decided by FxD after reviewing the reported problem',
        audit: { ctx: requestContext(req), adminId: user.id },
      })
      return NextResponse.json({ success: true, ...result })
    }

    if (body.decision === 'return') {
      const { error } = await admin.from('applications').update({
        hours_flagged_at: null, hours_flag_note: null,
        auto_release_at: new Date(Date.now() + HOURS_REVIEW_WINDOW_HOURS * 3600_000).toISOString(),
      }).eq('id', applicationId).eq('funding_status', 'funded')
      if (error) throw new Error(error.message)
      await logAudit(admin, { event: 'hours_returned', actor: { type: 'admin', id: user.id }, applicationId, ctx: requestContext(req),
        details: { note: typeof body.note === 'string' ? body.note.slice(0, 500) : null, new_review_window_hours: HOURS_REVIEW_WINDOW_HOURS } })
      return NextResponse.json({ success: true })
    }

    throw new PayoutError('Invalid request')
  } catch (err: any) {
    if (err instanceof PayoutError) return NextResponse.json({ error: err.message, code: err.code, ...(err.extra || {}) }, { status: err.status })
    console.error('[admin hours] error:', err?.message)
    return NextResponse.json({ error: 'Something went wrong. Refresh to see the current status.' }, { status: 500 })
  }
}
