import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { isAdminEmail } from '@/src/config/admin'

/**
 * FxD admin actions for expenses:
 *   decide_cap   approve or deny an organizer's expense cap request (approval also raises the role's allowance)
 *   add_rate     add or update an IRS mileage rate, effective from a date
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user || !isAdminEmail(user.email)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

    const body = await req.json().catch(() => ({}))
    const admin = createAdminClient()

    if (body.action === 'add_rate') {
      const effectiveDate = typeof body.effectiveDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.effectiveDate) ? body.effectiveDate : ''
      const cents = Math.round(Number(body.centsPerMile) * 100) / 100
      const source = typeof body.source === 'string' ? body.source.trim().slice(0, 200) : null
      if (!effectiveDate) return NextResponse.json({ error: 'Enter the date the rate takes effect' }, { status: 400 })
      if (!Number.isFinite(cents) || cents <= 0 || cents >= 1000) return NextResponse.json({ error: 'Enter the rate in cents per mile, e.g. 76' }, { status: 400 })
      const { error } = await admin.from('mileage_rates')
        .upsert({ effective_date: effectiveDate, cents_per_mile: cents, source: source || null }, { onConflict: 'effective_date' })
      if (error) throw new Error(error.message)
      return NextResponse.json({ success: true })
    }

    if (body.action === 'decide_cap') {
      const requestId = typeof body.requestId === 'string' ? body.requestId : ''
      const approve = body.decision === 'approve'
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : ''

      const { data: request } = await admin
        .from('expense_cap_requests')
        .select('id, job_id, organizer_id, requested_allowance, status, jobs ( title, event_id )')
        .eq('id', requestId).maybeSingle()
      if (!request) return NextResponse.json({ error: 'Request not found' }, { status: 404 })
      if (request.status !== 'pending') return NextResponse.json({ error: 'This request was already decided' }, { status: 400 })

      const { error } = await admin.from('expense_cap_requests').update({
        status: approve ? 'approved' : 'denied', admin_note: note || null, decided_at: new Date().toISOString(),
      }).eq('id', request.id).eq('status', 'pending')
      if (error) throw new Error(error.message)

      const job: any = Array.isArray(request.jobs) ? request.jobs[0] : request.jobs
      const amount = `$${Number(request.requested_allowance).toFixed(2)}`
      if (approve) {
        // The cap trigger now allows this amount for the role, so apply it
        const { error: jobError } = await admin.from('jobs')
          .update({ expense_allowance: request.requested_allowance }).eq('id', request.job_id)
        if (jobError) console.error('[admin] could not apply approved allowance:', jobError.message)
      }

      if (request.organizer_id) {
        await deliverNotice(admin, {
          userId: request.organizer_id,
          title: approve ? 'Expense allowance approved ✅' : 'Expense allowance not approved',
          message: approve
            ? `FxD approved a ${amount} expense allowance for "${job?.title || 'your role'}". It applies to hires you pay for from now on.`
            : `FxD didn’t approve the ${amount} expense allowance for "${job?.title || 'your role'}".${note ? ` Note: ${note}` : ''} The role keeps its standard limit.`,
          link: job?.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard',
          cta: 'View role',
          type: approve ? 'success' : 'info',
        })
      }
      return NextResponse.json({ success: true })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (err: any) {
    console.error('[admin expense-settings] error:', err?.message)
    return NextResponse.json({ error: 'Something went wrong' }, { status: 500 })
  }
}
