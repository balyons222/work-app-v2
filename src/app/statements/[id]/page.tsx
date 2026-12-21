import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { createClient as createServerClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'
import { buildStatements, fmt, viewerRole } from '@/src/utils/statements'
import PrintButton from '@/src/components/PrintButton'

export const dynamic = 'force-dynamic'

const date = (iso: string | null, utc = true) =>
  iso ? new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso).toLocaleDateString('en-US', { dateStyle: 'medium', ...(utc ? { timeZone: 'UTC' } : {}) }) : '—'

/** One booking's statement: what the organizer paid and for what, or what the contractor received. */
export default async function StatementPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound()
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const [s] = await buildStatements(createAdminClient(), [id])
  const viewer = s ? viewerRole(s, user.id, isAdminEmail(user.email)) : null
  if (!s || !viewer) notFound()
  const forContractor = viewer === 'contractor'
  // Contractors see what they received; while in progress nothing has been received yet
  const costs = forContractor ? (s.status === 'in_progress' ? [] : s.costs.filter(c => c.kind !== 'fee')) : s.costs
  const receivedCents = s.contractorPayCents + s.contractorReimbursedCents

  return (
    <div className="min-h-screen bg-slate-50 py-10 px-4 print:bg-white print:p-0">
      <div className="max-w-3xl mx-auto bg-white rounded-2xl border border-slate-200 p-6 sm:p-8 print:border-0 print:rounded-none">
        <div className="flex flex-wrap justify-between items-start gap-4 mb-6">
          <div>
            <p className="text-sm font-bold text-slate-500">FxD Events · Booking statement</p>
            <h1 className="text-2xl font-black text-slate-900">{s.jobTitle} at {s.eventTitle}</h1>
            <p className="text-sm text-slate-500">Booking {s.id}</p>
          </div>
          <div className="flex gap-2 print:hidden">
            <Link href="/statements" className="px-4 py-2 rounded-lg text-sm font-bold text-slate-700 border border-slate-300 hover:bg-slate-50">All statements</Link>
            <PrintButton />
          </div>
        </div>

        <dl className="grid sm:grid-cols-2 gap-x-8 gap-y-2 text-sm mb-6">
          <div><dt className="text-slate-500">Organizer</dt><dd className="font-bold">{s.organizerName}</dd></div>
          <div><dt className="text-slate-500">Contractor</dt><dd className="font-bold">{s.contractorName}</dd></div>
          <div><dt className="text-slate-500">Event date</dt><dd>{date(s.eventDate)}</dd></div>
          <div>
            <dt className="text-slate-500">Status</dt>
            <dd>{s.status === 'final' ? `Pay released ${date(s.settledAt)}` : s.status === 'cancelled' ? `Cancelled, settled ${date(s.settledAt)}` : 'In progress'}</dd>
          </div>
          {s.rate != null && <div><dt className="text-slate-500">Rate</dt><dd>${s.rate}{s.rateType === 'hourly' ? '/hr' : ' flat'}</dd></div>}
        </dl>

        {s.notes.map(n => (
          <p key={n} className="mb-4 text-sm bg-amber-50 border border-amber-200 text-amber-900 rounded-lg p-3" role="status">{n}</p>
        ))}

        <h2 className="text-lg font-black text-slate-900 mb-2">{forContractor ? 'What you received' : s.status === 'in_progress' ? 'What was paid at hiring' : 'What this booking cost'}</h2>
        <table className="w-full text-sm mb-6">
          <thead>
            <tr className="text-left text-slate-500 border-b border-slate-200">
              <th className="py-2 pr-3 font-bold">Item</th><th className="py-2 pr-3 font-bold">Date</th><th className="py-2 pr-3 font-bold">Receipt</th><th className="py-2 text-right font-bold">Amount</th>
            </tr>
          </thead>
          <tbody>
            {costs.map((c, i) => (
              <tr key={c.expenseId || `${c.kind}-${i}`} className="border-b border-slate-100 align-top">
                <td className="py-2 pr-3">
                  {c.label}
                  {c.description && <span className="block text-slate-500">{c.description}</span>}
                  {c.miles != null && <span className="block text-slate-500">{c.miles} miles</span>}
                </td>
                <td className="py-2 pr-3 whitespace-nowrap">{date(c.date)}</td>
                <td className="py-2 pr-3">
                  {c.receiptPath && c.expenseId
                    ? <a href={`/api/statements/receipt?id=${c.expenseId}`} target="_blank" rel="noopener" className="font-bold text-primary hover:underline">View<span className="sr-only"> receipt for {c.label}</span></a>
                    : c.kind === 'expense' ? <span className="text-slate-500">None (mileage)</span> : ''}
                </td>
                <td className="py-2 text-right tabular-nums whitespace-nowrap">{fmt(c.cents)}</td>
              </tr>
            ))}
            <tr className="font-black">
              <td className="py-2 pr-3" colSpan={3}>{forContractor ? 'Total received' : s.status === 'in_progress' ? 'Total paid at hiring' : 'Total cost'}</td>
              <td className="py-2 text-right tabular-nums">{fmt(forContractor ? receivedCents : s.totalCostCents)}</td>
            </tr>
          </tbody>
        </table>

        {!forContractor && s.payments.length > 0 && (
          <>
            <h2 className="text-lg font-black text-slate-900 mb-2">Card charges and refunds</h2>
            <table className="w-full text-sm mb-2">
              <tbody>
                {s.payments.map((p, i) => (
                  <tr key={`${p.kind}-${i}`} className="border-b border-slate-100">
                    <td className="py-2 pr-3">{p.label}{p.stripeId && <span className="block text-xs text-slate-500 font-mono">{p.stripeId}</span>}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{date(p.date)}</td>
                    <td className="py-2 text-right tabular-nums whitespace-nowrap">{fmt(p.cents)}</td>
                  </tr>
                ))}
                <tr className="font-black">
                  <td className="py-2 pr-3" colSpan={2}>Net paid</td>
                  <td className="py-2 text-right tabular-nums">{fmt(s.totalPaidCents)}</td>
                </tr>
              </tbody>
            </table>
            {s.status !== 'in_progress' && s.totalPaidCents === s.totalCostCents && (
              <p className="text-xs text-slate-500 mb-6">Net paid equals the total cost. Use these lines to match the charge and refund on your card statement.</p>
            )}
          </>
        )}

        {forContractor && s.transferId && (
          <p className="text-xs text-slate-500 mb-6">Paid to your Stripe account by transfer <span className="font-mono">{s.transferId}</span>. Stripe sends it on to your bank.</p>
        )}

        <p className="text-xs text-slate-500 border-t border-slate-200 pt-4">
          Reimbursed expenses were approved by the organizer against the receipts shown. Dates are in UTC.
          This statement is for your records and isn&apos;t a tax form. Ask your tax adviser how to report these amounts.
        </p>
      </div>
    </div>
  )
}
