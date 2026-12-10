import Link from 'next/link'
import { redirect, notFound } from 'next/navigation'
import Stripe from 'stripe'
import { createClient as createServerClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'
import { auditLabel } from '@/src/config/audit'
import { CANCEL_REASONS, LATE_CANCEL_SUMMARY } from '@/src/config/cancellation'
import { HOURS_REVIEW_WINDOW_HOURS } from '@/src/config/hours'
import PrintButton from '@/src/components/PrintButton'

export const dynamic = 'force-dynamic'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, { apiVersion: '2023-10-16' as any })

// Times in Eastern with seconds, plus UTC, so the record is unambiguous
const et = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'medium' }) + ' ET'
const fmt = (iso: string | number | null | undefined) => {
  if (iso == null || iso === '') return '—'
  const d = typeof iso === 'number' ? new Date(iso * 1000) : new Date(iso)
  return Number.isNaN(d.getTime()) ? String(iso) : et(d)
}
const usd = (c: number | null | undefined) => c == null ? '—' : `$${(c / 100).toFixed(2)}`

type Item = { at: Date; source: 'Evidence log' | 'Stripe' | 'Notice'; title: string; who?: string; lines: string[] }

// Details keys shown on the timeline, in plain words (others are shown as-is)
const DETAIL_LABELS: Record<string, string> = {
  amount_cents: 'Amount', labor_cents: 'Labor', fee_cents: 'Platform fee', expense_cents: 'Expense allowance',
  overtime_cap_cents: 'Extra-hours limit authorized', total_cents: 'Total', extra_labor_cents: 'Extra labor',
  paid_to_contractor_cents: 'Paid to contractor', refunded_to_organizer_cents: 'Refunded to organizer',
  refund_cents: 'Refund', fee_kept_cents: 'Fee kept', late_pay_cents: 'Late-cancellation pay', overtime_labor_cents: 'Extra-hours labor',
  submitted_hours: 'Hours submitted', approved_hours: 'Hours approved', hours: 'Hours', estimated_hours: 'Hours estimated',
  review_deadline: 'Organizer review deadline', adjust_reason: 'Reason given', note: 'Note', released_by: 'Released by',
  dispute_deadline: 'Dispute deadline', authorization_sha256: 'Authorization text fingerprint (SHA-256)',
  stripe_terms_consent: 'Stripe Terms checkbox', card_saved_for_extra_hours: 'Card saved for extra hours',
  evidence_due_by: 'Evidence due by', reason: 'Reason', status: 'Status', decision: 'Decision',
}
const HIDDEN = new Set(['authorization_text', 'authorization_text_shown', 'organizer_id', 'contractor_id'])

function detailLines(details: any): string[] {
  if (!details || typeof details !== 'object') return []
  const out: string[] = []
  for (const [k, v] of Object.entries(details)) {
    if (HIDDEN.has(k) || v == null || v === '') continue
    const label = DETAIL_LABELS[k] ?? k.replace(/_/g, ' ')
    let val: string
    if (k.endsWith('_cents') && typeof v === 'number') val = usd(v)
    else if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) val = fmt(v)
    else if (typeof v === 'object') val = JSON.stringify(v)
    else val = String(v)
    out.push(`${label}: ${val}`)
  }
  return out
}

async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try { return await fn() } catch (err: any) { console.error('[evidence]', err?.message); return null }
}

/** Admin: everything FxD can show about one booking, for a card dispute or a contractor/organizer complaint. */
export default async function EvidenceRecord({ params }: { params: Promise<{ id: string }> }) {
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdminEmail(user.email)) redirect('/dashboard')

  const { id } = await params
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound()
  const admin = createAdminClient()

  const { data: appData } = await admin.from('applications').select('*').eq('id', id).maybeSingle()
  if (!appData) notFound()
  const app = appData as any
  const { data: jobData } = await admin.from('jobs')
    .select('id, title, rate, rate_type, estimated_hours, start_date, start_time, end_date, organizer_id, event_id, events ( title, event_date, location )')
    .eq('id', app.job_id).maybeSingle()
  const job = (jobData || {}) as any
  const ev = (Array.isArray(job.events) ? job.events[0] : job.events) || {}

  const { data: audit } = await admin.from('audit_events').select('*').eq('application_id', id).order('occurred_at', { ascending: true })
  const peopleIds = [...new Set([job.organizer_id, app.applicant_id, ...(audit || []).map(a => a.actor_id)].filter(Boolean))] as string[]
  const { data: people } = await admin.from('profiles').select('id, full_name, company_name, email, accepted_tos_at').in('id', peopleIds)
  const person = (pid: string | null | undefined) => people?.find(p => p.id === pid)
  const nameOf = (pid: string | null | undefined) => { const p = person(pid); return p ? (p.company_name || p.full_name || p.email || pid) : pid || '—' }
  const organizer = person(job.organizer_id)
  const contractor = person(app.applicant_id)
  const roleOf = (pid: string | null | undefined) => pid === job.organizer_id ? 'organizer' : pid === app.applicant_id ? 'contractor' : 'admin'

  // Stripe: the original payment, its checkout page, refunds, transfers, disputes; plus extra hours
  const pi = app.stripe_payment_intent_id
    ? await safe(() => stripe.paymentIntents.retrieve(app.stripe_payment_intent_id, { expand: ['latest_charge'] })) : null
  const charge = (pi?.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null) as Stripe.Charge | null
  const session = pi ? (await safe(() => stripe.checkout.sessions.list({ payment_intent: pi.id, limit: 1 })))?.data?.[0] ?? null : null
  const otPi = app.overtime_payment_intent_id
    ? await safe(() => stripe.paymentIntents.retrieve(app.overtime_payment_intent_id, { expand: ['latest_charge'] })) : null
  const otCharge = (otPi?.latest_charge && typeof otPi.latest_charge === 'object' ? otPi.latest_charge : null) as Stripe.Charge | null
  const refunds = [
    ...((pi && (await safe(() => stripe.refunds.list({ payment_intent: pi.id, limit: 20 })))?.data) || []),
    ...((otPi && (await safe(() => stripe.refunds.list({ payment_intent: otPi.id, limit: 20 })))?.data) || []),
  ]
  const transfers = (await safe(() => stripe.transfers.list({ transfer_group: `application_${id}`, limit: 20 })))?.data || []
  const disputes = [
    ...((pi && (await safe(() => stripe.disputes.list({ payment_intent: pi.id, limit: 10 })))?.data) || []),
    ...((otPi && (await safe(() => stripe.disputes.list({ payment_intent: otPi.id, limit: 10 })))?.data) || []),
  ]

  // Notices sent to either side that mention this role (matched by title)
  const titleLike = `%${String(job.title || '').replace(/[%_\\]/g, m => `\\${m}`)}%`
  const { data: notices } = job.title
    ? await admin.from('notifications').select('user_id, title, message, created_at')
      .in('user_id', [job.organizer_id, app.applicant_id].filter(Boolean)).ilike('message', titleLike)
      .gte('created_at', app.created_at || '1970-01-01').order('created_at', { ascending: true }).limit(60)
    : { data: [] as any[] }

  // Timeline
  const items: Item[] = []
  for (const a of audit || []) {
    const who = a.actor_type === 'user' ? `${nameOf(a.actor_id)} (${roleOf(a.actor_id)})`
      : a.actor_type === 'admin' ? `FxD admin${a.actor_id ? ` ${nameOf(a.actor_id)}` : ''}` : a.actor_type === 'stripe' ? 'Stripe' : 'FxD system'
    const lines = detailLines(a.details)
    if (a.ip) lines.push(`IP address: ${a.ip}`)
    if (a.user_agent) lines.push(`Browser: ${a.user_agent}`)
    if (a.stripe_id) lines.push(`Stripe reference: ${a.stripe_id}`)
    items.push({ at: new Date(a.occurred_at), source: 'Evidence log', title: auditLabel(a.event), who, lines })
  }
  if (session) items.push({ at: new Date(session.created * 1000), source: 'Stripe', title: 'Checkout page created', lines: [`Session ${session.id}`] })
  for (const [c, label] of [[charge, 'Booking payment charged'], [otCharge, 'Extra hours charged']] as const) {
    if (!c) continue
    const card = c.payment_method_details?.card
    items.push({
      at: new Date(c.created * 1000), source: 'Stripe', title: label, lines: [
        `Amount: ${usd(c.amount)}`, `Charge ${c.id}`,
        ...(card ? [`Card: ${card.brand} ending ${card.last4}${card.checks?.cvc_check ? `, CVC check ${card.checks.cvc_check}` : ''}${card.checks?.address_postal_code_check ? `, ZIP check ${card.checks.address_postal_code_check}` : ''}`] : []),
        ...(c.billing_details?.email ? [`Billing email: ${c.billing_details.email}`] : []),
        ...(c.outcome?.risk_level ? [`Stripe risk level: ${c.outcome.risk_level}`] : []),
      ],
    })
  }
  for (const r of refunds) items.push({ at: new Date(r.created * 1000), source: 'Stripe', title: 'Refund to organizer', lines: [`Amount: ${usd(r.amount)}`, `Status: ${r.status}`, `Refund ${r.id}`] })
  for (const t of transfers) items.push({ at: new Date(t.created * 1000), source: 'Stripe', title: t.metadata?.part === 'overtime' ? 'Extra-hours pay sent to contractor' : t.metadata?.type === 'cancellation' ? 'Cancellation pay sent to contractor' : 'Pay sent to contractor', lines: [`Amount: ${usd(t.amount)}`, `Transfer ${t.id}${t.reversed ? ' (reversed)' : ''}`] })
  for (const d of disputes) items.push({ at: new Date(d.created * 1000), source: 'Stripe', title: 'Card dispute', lines: [`Amount: ${usd(d.amount)}`, `Reason: ${d.reason}`, `Status: ${d.status}`, ...(d.evidence_details?.due_by ? [`Evidence due by: ${fmt(d.evidence_details.due_by)}`] : []), `Dispute ${d.id}`] })
  for (const n of notices || []) items.push({ at: new Date(n.created_at), source: 'Notice', title: `Notice to ${roleOf(n.user_id)}: ${n.title}`, lines: [n.message || ''] })
  items.sort((x, y) => x.at.getTime() - y.at.getTime())

  const paidEvent = (audit || []).find(a => a.event === 'booking_paid')
  const authText: string | null = (session as any)?.custom_text?.submit?.message
    ?? (paidEvent?.details as any)?.authorization_text_shown
    ?? null
  const tosConsent = (session as any)?.consent?.terms_of_service ?? null
  const hasLog = (audit || []).length > 0

  // Booking record: current values, for bookings made before the evidence log existed
  const record: [string, string][] = [
    ['Hired', fmt(app.hired_at)],
    ['Paid at hiring', `${usd(app.funded_amount_cents)} (labor ${usd(app.funded_labor_cents)})`],
    ['Extra-hours limit authorized', usd(app.overtime_cap_cents)],
    ['Hours submitted', app.hours_submitted_at ? `${app.submitted_hours ?? 'job complete'} at ${fmt(app.hours_submitted_at)}` : '—'],
    ['Organizer review deadline', fmt(app.auto_release_at)],
    ['Hours approved', app.actual_hours != null ? String(app.actual_hours) : '—'],
    ['Problem reported', app.hours_flagged_at ? `${fmt(app.hours_flagged_at)}: ${app.hours_flag_note || ''}` : '—'],
    ['Extra hours charged', app.overtime_charge_id ? `${usd((app.overtime_labor_cents || 0) + (app.overtime_fee_cents || 0))} (${app.overtime_charge_id})` : '—'],
    ['Released by', app.released_by || '—'],
    ['Payment status', `${app.payment_status || '—'} / ${app.funding_status || '—'}`],
    ['Cancellation', app.cancel_reason ? `${app.cancel_reason} at ${fmt(app.cancel_requested_at)}${app.cancel_note ? `: ${app.cancel_note}` : ''}` : '—'],
    ['No-show dispute', app.disputed_at ? `${fmt(app.disputed_at)}: ${app.dispute_note || ''}` : '—'],
    ['Cancellation result', app.cancel_resolution ? `${app.cancel_resolution} at ${fmt(app.cancel_resolved_at)} (refund ${usd(app.refunded_cents)}, late pay ${usd(app.late_cancel_cents)})` : '—'],
  ]

  // Plain-language summary to paste into Stripe's dispute form
  const released = (audit || []).find(a => a.event === 'pay_released')
  const submitted = [...(audit || [])].reverse().find(a => a.event === 'hours_submitted')
  const summary = [
    `FxD Events is an event staffing marketplace. ${organizer?.company_name || organizer?.full_name || 'The organizer'} booked ${contractor?.full_name || 'a contractor'} for "${job.title}" at ${ev.title || 'their event'}${ev.event_date ? ` on ${ev.event_date}` : ''}${ev.location ? ` (${ev.location})` : ''}.`,
    charge ? `The organizer paid ${usd(charge.amount)} at booking on ${fmt(charge.created)}${charge.payment_method_details?.card ? ` with a ${charge.payment_method_details.card.brand} card ending ${charge.payment_method_details.card.last4}` : ''}.` : '',
    organizer?.accepted_tos_at ? `The organizer accepted the FxD Events Terms on ${fmt(organizer.accepted_tos_at)}.` : '',
    authText ? `At checkout the organizer was shown and agreed to: "${authText}"` : '',
    submitted ? `The contractor submitted ${(submitted.details as any)?.hours ?? 'completion of'} ${(submitted.details as any)?.hours != null ? 'hours' : 'the job'} on ${fmt(submitted.occurred_at)}. The organizer was notified and had ${HOURS_REVIEW_WINDOW_HOURS} hours to approve, adjust or report a problem.` : '',
    released ? `Pay was released on ${fmt(released.occurred_at)} by ${(released.details as any)?.released_by === 'auto' ? 'automatic approval after the review deadline passed with no response' : (released.details as any)?.released_by === 'admin' ? 'FxD after reviewing a reported problem' : 'the organizer'}${(released.details as any)?.approved_hours != null ? `, for ${(released.details as any).approved_hours} hours` : ''}.` : '',
    otCharge ? `Approved hours beyond the estimate were charged ${usd(otCharge.amount)} on ${fmt(otCharge.created)}, within the limit the organizer authorized at checkout.` : '',
    refunds.length ? `Unused funds were refunded to the organizer: ${refunds.map(r => `${usd(r.amount)} on ${fmt(r.created)}`).join('; ')}.` : '',
    'The full time-stamped record is attached.',
  ].filter(Boolean).join(' ')

  return (
    <div className="min-h-screen bg-gray-50 p-8 print:bg-white print:p-0">
      <div className="max-w-4xl mx-auto text-gray-900">
        <div className="flex justify-between items-center mb-4 print:hidden">
          <Link href="/admin/evidence" className="text-sm font-bold text-gray-500 hover:underline">← Dispute evidence</Link>
          <PrintButton />
        </div>

        <h1 className="text-2xl font-black">Booking record: {job.title || 'Role'}</h1>
        <p className="text-sm text-gray-600 mb-1">{ev.title || 'Event'}{ev.event_date ? ` · ${ev.event_date}` : ''}{ev.location ? ` · ${ev.location}` : ''}</p>
        <p className="text-xs text-gray-500 mb-6">Booking {id} · Prepared {et(new Date())} from FxD Events&apos; evidence log and Stripe records</p>

        {!hasLog && (
          <p role="note" className="mb-6 text-sm bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-3 py-2">
            This booking has no evidence-log entries (it predates the log). The timeline shows Stripe records and notices only; see the booking record below.
          </p>
        )}

        <section className="bg-white rounded-xl border border-gray-200 p-5 mb-5 break-inside-avoid">
          <h2 className="text-lg font-black mb-2">Parties and service</h2>
          <dl className="text-sm grid sm:grid-cols-[12rem_1fr] gap-x-3 gap-y-1">
            <dt className="text-gray-500">Organizer (customer)</dt><dd>{organizer?.company_name ? `${organizer.company_name} · ` : ''}{organizer?.full_name || '—'} · {organizer?.email || '—'}</dd>
            <dt className="text-gray-500">Contractor</dt><dd>{contractor?.full_name || '—'} · {contractor?.email || '—'}</dd>
            <dt className="text-gray-500">Role</dt><dd>{job.title} · {job.rate_type === 'hourly' ? `$${job.rate}/hr, ${job.estimated_hours ?? '—'} hrs estimated` : `$${job.rate} flat`}</dd>
            <dt className="text-gray-500">Service dates</dt><dd>{job.start_date || ev.event_date || '—'}{job.start_time ? ` ${job.start_time}` : ''}{job.end_date && job.end_date !== job.start_date ? ` to ${job.end_date}` : ''}</dd>
          </dl>
        </section>

        <section className="bg-white rounded-xl border border-gray-200 p-5 mb-5 break-inside-avoid">
          <h2 className="text-lg font-black mb-2">What the organizer agreed to</h2>
          <dl className="text-sm grid sm:grid-cols-[12rem_1fr] gap-x-3 gap-y-2">
            <dt className="text-gray-500">FxD Events Terms</dt><dd>{organizer?.accepted_tos_at ? `Accepted ${fmt(organizer.accepted_tos_at)} (account record)` : 'No acceptance on record'}</dd>
            <dt className="text-gray-500">Stripe Terms checkbox</dt><dd>{tosConsent ? `Recorded by Stripe: ${tosConsent}` : 'Not used for this payment'}</dd>
            <dt className="text-gray-500">Shown above Pay at checkout</dt><dd>{authText ? <q className="italic">{authText}</q> : 'No checkout text on record (older booking)'}</dd>
            <dt className="text-gray-500">Cancellation policy</dt>
            <dd><ul className="list-disc pl-4">{CANCEL_REASONS.map(r => <li key={r.value}>{r.label}: {r.help}</li>)}<li>{LATE_CANCEL_SUMMARY}</li></ul></dd>
            <dt className="text-gray-500">Hours review</dt><dd>The organizer has {HOURS_REVIEW_WINDOW_HOURS} hours after the contractor submits to approve, adjust or report a problem; otherwise the submission is treated as approved.</dd>
          </dl>
        </section>

        <section className="bg-white rounded-xl border border-gray-200 p-5 mb-5">
          <h2 className="text-lg font-black mb-3">Timeline</h2>
          {items.length === 0 ? <p className="text-sm text-gray-500 italic">Nothing recorded.</p> : (
            <ol className="text-sm">
              {items.map((it, i) => (
                <li key={i} className="grid sm:grid-cols-[13rem_1fr] gap-x-3 py-2 border-b border-gray-100 last:border-b-0 break-inside-avoid">
                  <div className="text-gray-600 tabular-nums">{et(it.at)}<span className="block text-[11px] text-gray-400">{it.at.toISOString()}</span></div>
                  <div>
                    <p className="font-bold">{it.title} <span className="font-normal text-[11px] uppercase tracking-wide text-gray-400">{it.source}</span></p>
                    {it.who && <p className="text-gray-600">By {it.who}</p>}
                    {it.lines.filter(Boolean).map((l, j) => <p key={j} className="text-gray-700 break-words">{l}</p>)}
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="bg-white rounded-xl border border-gray-200 p-5 mb-5 break-inside-avoid">
          <h2 className="text-lg font-black mb-2">Booking record (current values)</h2>
          <dl className="text-sm grid sm:grid-cols-[12rem_1fr] gap-x-3 gap-y-1">
            {record.map(([k, v]) => <div key={k} className="contents"><dt className="text-gray-500">{k}</dt><dd className="break-words">{v}</dd></div>)}
          </dl>
        </section>

        <section className="bg-white rounded-xl border border-gray-200 p-5 mb-5 break-inside-avoid">
          <h2 className="text-lg font-black mb-1">Summary for Stripe</h2>
          <p className="text-xs text-gray-500 mb-2 print:hidden">Paste into the dispute&apos;s explanation field, check it against the timeline, and attach this page as a PDF.</p>
          <p className="text-sm whitespace-pre-wrap border border-gray-200 rounded-lg p-3 bg-gray-50 select-all">{summary}</p>
        </section>
      </div>
    </div>
  )
}
