import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient as createServerClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STRIPE_ID = /^(pi|ch|py|dp|du|cs|tr)_[A-Za-z0-9_]+$/

const fmt = (iso: string | null | undefined) => iso
  ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET'
  : '—'

/**
 * Admin: find a booking's evidence record. Accepts a booking (application) id or any Stripe id from a
 * dispute email: payment intent (pi_), charge (ch_/py_), dispute (dp_/du_) or checkout session (cs_).
 */
export default async function EvidenceSearch({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user || !isAdminEmail(user.email)) redirect('/dashboard')

  const admin = createAdminClient()
  const q = ((await searchParams).q || '').trim()
  let notFound = false

  if (q) {
    if (UUID.test(q)) redirect(`/admin/evidence/${q}`)
    if (STRIPE_ID.test(q)) {
      const { data: apps } = await admin.from('applications').select('id')
        .or(`stripe_payment_intent_id.eq.${q},stripe_charge_id.eq.${q},overtime_payment_intent_id.eq.${q},overtime_charge_id.eq.${q}`).limit(1)
      if (apps?.[0]) redirect(`/admin/evidence/${apps[0].id}`)
      const { data: logged } = await admin.from('audit_events').select('application_id')
        .not('application_id', 'is', null)
        .or(`stripe_id.eq.${q},details->>charge.eq.${q},details->>payment_intent.eq.${q},details->>checkout_session.eq.${q}`).limit(1)
      if (logged?.[0]?.application_id) redirect(`/admin/evidence/${logged[0].application_id}`)
    }
    notFound = true
  }

  // Card disputes: the latest state of each one
  const { data: disputeRows } = await admin.from('audit_events')
    .select('occurred_at, event, application_id, stripe_id, details')
    .in('event', ['dispute_opened', 'dispute_updated', 'dispute_closed'])
    .order('occurred_at', { ascending: false }).limit(200)
  const latest = new Map<string, any>()
  for (const r of disputeRows || []) if (r.stripe_id && !latest.has(r.stripe_id)) latest.set(r.stripe_id, r)
  const disputes = [...latest.values()]
  const open = disputes.filter(d => d.event !== 'dispute_closed')
  const closed = disputes.filter(d => d.event === 'dispute_closed').slice(0, 20)

  const row = (d: any) => {
    const det = d.details || {}
    return (
      <li key={d.stripe_id} className="flex flex-wrap justify-between gap-2 border-b border-gray-100 last:border-b-0 py-3 text-sm">
        <div>
          <p className="font-bold text-gray-900">${((det.amount_cents || 0) / 100).toFixed(2)} · {det.reason || 'unknown reason'} · {det.status}</p>
          <p className="text-gray-500">{d.stripe_id} · charge {det.charge || '—'}{d.event !== 'dispute_closed' && det.evidence_due_by ? ` · respond by ${fmt(det.evidence_due_by)}` : ''}</p>
        </div>
        {d.application_id
          ? <Link href={`/admin/evidence/${d.application_id}`} className="font-bold text-blue-700 hover:underline self-center">Open evidence</Link>
          : <span className="text-gray-500 self-center">No booking matched</span>}
      </li>
    )
  }

  return (
    <div className="min-h-screen bg-gray-50 p-8">
      <div className="max-w-4xl mx-auto">
        <Link href="/admin" className="text-sm font-bold text-gray-500 hover:underline">← Admin</Link>
        <h1 className="text-3xl font-black text-gray-900 mt-2 mb-1">Dispute evidence</h1>
        <p className="text-gray-500 mb-6">Paste the payment, charge or dispute ID from Stripe&apos;s email, or a booking ID.</p>

        <form action="/admin/evidence" className="flex gap-2 mb-2">
          <label htmlFor="evidence-q" className="sr-only">Stripe or booking ID</label>
          <input id="evidence-q" name="q" defaultValue={q} placeholder="pi_…, ch_…, dp_… or booking ID"
            className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono" />
          <button className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-slate-900 hover:bg-slate-800">Find</button>
        </form>
        {notFound && <p role="alert" className="text-sm font-bold text-red-700 mb-4">No booking found for “{q}”. Subscription charges aren&apos;t bookings.</p>}

        <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 mt-6">
          <h2 className="text-xl font-black text-gray-900 mb-1">Open card disputes</h2>
          {open.length === 0 ? <p className="text-sm text-gray-500 italic">None.</p> : <ul>{open.map(row)}</ul>}
        </section>
        {closed.length > 0 && (
          <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 mt-6">
            <h2 className="text-xl font-black text-gray-900 mb-1">Recently closed</h2>
            <ul>{closed.map(row)}</ul>
          </section>
        )}
      </div>
    </div>
  )
}
