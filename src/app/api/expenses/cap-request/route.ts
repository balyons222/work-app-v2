import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { sendNoticeEmail } from '@/src/utils/deliverNotice'
import { getAdminEmails } from '@/src/config/admin'
import { MAX_EXPENSE_ALLOWANCE_USD, defaultExpenseCapUsd, roleLaborUsd } from '@/src/config/expenses'

/**
 * Organizer asks FxD to approve an expense allowance above the role's default cap
 * (greater of $150 or 50% of estimated labor). FxD reviews it on /admin.
 * One open request per role: a new request replaces a pending one.
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await req.json().catch(() => ({}))
    const jobId = typeof body.jobId === 'string' ? body.jobId : ''
    const requested = Math.round(Number(body.requestedAllowance) * 100) / 100
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 1000) : ''

    const admin = createAdminClient()
    const { data: job } = await admin
      .from('jobs').select('id, title, organizer_id, rate, rate_type, estimated_hours, event_id, events ( title )')
      .eq('id', jobId).maybeSingle()
    if (!job || job.organizer_id !== user.id) return NextResponse.json({ error: 'Role not found' }, { status: 404 })

    const cap = defaultExpenseCapUsd(roleLaborUsd(job))
    if (!Number.isFinite(requested) || requested <= cap) {
      return NextResponse.json({ error: `This role already allows up to $${cap.toFixed(2)} without approval.` }, { status: 400 })
    }
    if (requested > MAX_EXPENSE_ALLOWANCE_USD) {
      return NextResponse.json({ error: `The most FxD can approve is $${MAX_EXPENSE_ALLOWANCE_USD.toLocaleString()} per role.` }, { status: 400 })
    }
    if (reason.length < 10) {
      return NextResponse.json({ error: 'Tell us what the expenses are for (e.g. flights and two hotel nights).' }, { status: 400 })
    }

    // Replace an open request for this role rather than stacking them
    await admin.from('expense_cap_requests').delete().eq('job_id', job.id).eq('status', 'pending')
    const { error } = await admin.from('expense_cap_requests').insert({
      job_id: job.id, organizer_id: user.id, requested_allowance: requested, reason,
    })
    if (error) throw new Error(error.message)

    const { data: org } = await admin.from('profiles').select('full_name, company_name').eq('id', user.id).maybeSingle()
    const eventTitle = (Array.isArray(job.events) ? job.events[0] : job.events as any)?.title || 'an event'
    const adminEmails = getAdminEmails()
    if (adminEmails.length === 0) console.error('[cap-request] ADMIN_EMAILS is not set; nobody was emailed about this request')
    else await sendNoticeEmail(adminEmails, {
      userId: '',
      title: 'Expense cap increase requested',
      message: `${org?.company_name || org?.full_name || 'An organizer'} asked to raise the expense allowance for "${job.title}" at ${eventTitle} to $${requested.toFixed(2)} (default cap $${cap.toFixed(2)}). Reason: ${reason}`,
      subject: `Cap request: $${requested.toFixed(2)} for ${job.title}`,
      link: '/admin',
      cta: 'Review in admin',
      type: 'info',
    })

    return NextResponse.json({ success: true })
  } catch (err: any) {
    console.error('[cap-request] error:', err?.message)
    return NextResponse.json({ error: 'Could not send the request' }, { status: 500 })
  }
}
