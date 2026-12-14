import { createClient as createServerClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { redirect } from 'next/navigation'
import DeleteUserButton from '@/src/components/DeleteUserButton'
import AdminExpenseSettings from '@/src/components/AdminExpenseSettings'
import AdminNoShowDisputes, { type NoShowRow } from '@/src/components/AdminNoShowDisputes'
import AdminHoursDisputes, { type HoursDisputeRow } from '@/src/components/AdminHoursDisputes'
import AdminFailedPayouts, { type FailedPayoutRow } from '@/src/components/AdminFailedPayouts'
import { isAdminEmail } from '@/src/config/admin'
import { defaultExpenseCapUsd, roleLaborUsd } from '@/src/config/expenses'

export default async function AdminDashboard() {
  const supabase = await createServerClient()
  
  // 1. Security Check: Ensure only YOU can view this page
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdminEmail(user.email)) {
    redirect('/dashboard') // Kick unauthorized users back to the main dashboard
  }

  // 2. Fetch all profiles. Service role is required: private columns aren't readable by normal users
  const supabaseAdmin = createAdminClient()
  const { data: users } = await supabaseAdmin
    .from('profiles')
    .select('*')
    .order('created_at', { ascending: false })

  // Expense safeguards: pending cap requests and the IRS mileage rate table
  const { data: capRows } = await supabaseAdmin
    .from('expense_cap_requests')
    .select('id, requested_allowance, reason, created_at, organizer_id, jobs ( title, rate, rate_type, estimated_hours, events ( title ) )')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
  const nameById = new Map((users || []).map(u => [u.id, u.company_name || u.full_name || 'Organizer']))
  const capRequests = (capRows || []).map((r: any) => {
    const job = Array.isArray(r.jobs) ? r.jobs[0] : r.jobs
    const labor = roleLaborUsd(job || {})
    return {
      id: r.id,
      requested_allowance: Number(r.requested_allowance),
      reason: r.reason,
      created_at: r.created_at,
      labor,
      default_cap: defaultExpenseCapUsd(labor),
      job_title: job?.title || 'Role',
      event_title: (Array.isArray(job?.events) ? job.events[0] : job?.events)?.title || 'Event',
      organizer_name: nameById.get(r.organizer_id) || 'Organizer',
    }
  })
  // No-show reports: disputed ones need a decision
  const { data: noShowApps } = await supabaseAdmin
    .from('applications')
    .select('id, applicant_id, funding_status, cancel_note, dispute_note, cancel_requested_at, dispute_deadline, jobs ( title, organizer_id, events ( title ) )')
    .in('funding_status', ['disputed', 'no_show_reported'])
    .order('cancel_requested_at', { ascending: true })
  const noShows: NoShowRow[] = (noShowApps || []).map((a: any) => {
    const job = Array.isArray(a.jobs) ? a.jobs[0] : a.jobs
    const ev = Array.isArray(job?.events) ? job.events[0] : job?.events
    return {
      id: a.id,
      status: a.funding_status,
      job_title: job?.title || 'Role',
      event_title: ev?.title || 'Event',
      organizer_name: nameById.get(job?.organizer_id) || 'Organizer',
      contractor_name: nameById.get(a.applicant_id) || 'Contractor',
      organizer_note: a.cancel_note,
      contractor_note: a.dispute_note,
      reported_at: a.cancel_requested_at,
      dispute_deadline: a.dispute_deadline,
    }
  }).sort((x, y) => Number(y.status === 'disputed') - Number(x.status === 'disputed'))

  // Submissions an organizer reported a problem with
  const { data: flaggedApps } = await supabaseAdmin
    .from('applications')
    .select('id, applicant_id, submitted_hours, hours_note, hours_flag_note, hours_flagged_at, jobs ( title, rate, rate_type, estimated_hours, organizer_id, events ( title ) )')
    .eq('funding_status', 'funded')
    .not('hours_flagged_at', 'is', null)
    .order('hours_flagged_at', { ascending: true })
  const hoursDisputes: HoursDisputeRow[] = (flaggedApps || []).map((a: any) => {
    const job = Array.isArray(a.jobs) ? a.jobs[0] : a.jobs
    const ev = Array.isArray(job?.events) ? job.events[0] : job?.events
    return {
      id: a.id,
      job_title: job?.title || 'Role',
      event_title: ev?.title || 'Event',
      organizer_name: nameById.get(job?.organizer_id) || 'Organizer',
      contractor_name: nameById.get(a.applicant_id) || 'Contractor',
      rate_type: job?.rate_type ?? null,
      rate: job?.rate ?? null,
      estimated_hours: job?.estimated_hours ?? null,
      submitted_hours: a.submitted_hours == null ? null : Number(a.submitted_hours),
      contractor_note: a.hours_note,
      organizer_note: a.hours_flag_note,
      flagged_at: a.hours_flagged_at,
    }
  })

  const { data: rates } = await supabaseAdmin
    .from('mileage_rates').select('effective_date, cents_per_mile, source').order('effective_date', { ascending: false })

  // Card disputes whose latest event isn't 'closed'
  const { data: disputeEvents } = await supabaseAdmin.from('audit_events').select('stripe_id, event')
    .in('event', ['dispute_opened', 'dispute_updated', 'dispute_closed']).order('occurred_at', { ascending: false }).limit(200)
  const latestDispute = new Map<string, string>()
  for (const d of disputeEvents || []) if (d.stripe_id && !latestDispute.has(d.stripe_id)) latestDispute.set(d.stripe_id, d.event)
  const openDisputes = [...latestDispute.values()].filter(e => e !== 'dispute_closed').length

  // Payouts Stripe refused that still haven't gone through
  const { data: failEvents } = await supabaseAdmin.from('audit_events').select('application_id, occurred_at, details')
    .eq('event', 'payout_failed').order('occurred_at', { ascending: false }).limit(200)
  const latestFail = new Map<string, { occurred_at: string; details: any; attempts: number }>()
  for (const f of failEvents || []) {
    if (!f.application_id) continue
    const seen = latestFail.get(f.application_id)
    if (seen) seen.attempts++
    else latestFail.set(f.application_id, { occurred_at: f.occurred_at, details: f.details || {}, attempts: 1 })
  }
  let failedPayouts: FailedPayoutRow[] = []
  if (latestFail.size > 0) {
    const { data: unpaid } = await supabaseAdmin.from('applications')
      .select('id, applicant_id, jobs ( title, organizer_id, events ( title ) )')
      .in('id', [...latestFail.keys()]).eq('funding_status', 'funded').or('payment_status.is.null,payment_status.neq.paid')
    failedPayouts = (unpaid || []).map((a: any) => {
      const job = Array.isArray(a.jobs) ? a.jobs[0] : a.jobs
      const ev = Array.isArray(job?.events) ? job.events[0] : job?.events
      const f = latestFail.get(a.id)!
      const d = f.details
      return {
        id: a.id,
        job_title: job?.title || 'Role',
        event_title: ev?.title || 'Event',
        organizer_name: nameById.get(job?.organizer_id) || 'Organizer',
        contractor_name: nameById.get(a.applicant_id) || 'Contractor',
        amount_cents: Number(d.amount_cents) || 0,
        approved_hours: d.approved_hours == null ? null : Number(d.approved_hours),
        amount_cents_requested: d.amount_cents_requested == null ? null : Number(d.amount_cents_requested),
        adjust_reason: d.adjust_reason ?? null,
        stripe_code: d.stripe_code ?? null,
        stripe_message: d.stripe_message ?? null,
        attempted_by: d.attempted_by ?? null,
        last_failed_at: f.occurred_at,
        attempts: f.attempts,
      }
    }).sort((x, y) => x.last_failed_at.localeCompare(y.last_failed_at))
  }

  // 3. Render the UI
  return (
    <div className="min-h-screen bg-gray-50 p-8">
      <div className="max-w-4xl mx-auto">
        <h1 className="text-3xl font-black text-gray-900 mb-2">Platform Admin</h1>
        <p className="text-gray-500 mb-8">Manage FxD Events users and profiles.</p>

        <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 mb-8">
          <div className="flex flex-wrap justify-between items-center gap-3">
            <div>
              <h2 className="text-xl font-black text-gray-900 mb-1">Dispute evidence</h2>
              <p className="text-sm text-gray-500">{openDisputes > 0 ? `${openDisputes} open card dispute${openDisputes === 1 ? '' : 's'}.` : 'No open card disputes.'} Look up any booking&apos;s time-stamped record.</p>
            </div>
            <form action="/admin/evidence" className="flex gap-2">
              <label htmlFor="admin-evidence-q" className="sr-only">Stripe or booking ID</label>
              <input id="admin-evidence-q" name="q" placeholder="pi_…, ch_…, dp_… or booking ID" className="w-64 border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono" />
              <button className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-slate-900 hover:bg-slate-800">Find</button>
            </form>
          </div>
        </section>

        <AdminFailedPayouts rows={failedPayouts} />

        <AdminHoursDisputes rows={hoursDisputes} />

        <AdminNoShowDisputes rows={noShows} />

        <AdminExpenseSettings requests={capRequests} rates={rates || []} />

        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden">
          {users?.map(targetUser => (
            <div key={targetUser.id} className="flex justify-between items-center p-4 border-b border-gray-100 last:border-b-0 hover:bg-gray-50 transition-colors">
              <div>
                <p className="font-bold text-gray-900">{targetUser.full_name || 'Incomplete Profile'}</p>
                <div className="flex gap-3 items-center mt-1">
                  <p className="text-sm text-gray-500">{targetUser.email}</p>
                  <span className="text-[10px] bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full uppercase font-bold tracking-wider">
                    {targetUser.role || 'No Role'}
                  </span>
                </div>
              </div>
              
              {/* Your button component securely passed the user ID */}
              <DeleteUserButton targetUserId={targetUser.id} />
            </div>
          ))}

          {(!users || users.length === 0) && (
            <div className="p-12 text-center text-gray-500">No users found.</div>
          )}
        </div>
      </div>
    </div>
  )
}