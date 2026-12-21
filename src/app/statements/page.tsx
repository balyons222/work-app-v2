import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient as createServerClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { buildStatements, defaultRange, fmt, isDate, settledApplicationIds, type StatementRole } from '@/src/utils/statements'

export const dynamic = 'force-dynamic'

const NOTICES: Record<string, string> = {
  'no-receipts': 'No receipts were attached to reimbursed expenses in this range.',
  'too-many': 'That range has more than 300 receipts. Choose a shorter date range.',
  'too-large': 'The receipts in that range are larger than 45 MB together. Choose a shorter date range.',
  'bad-range': 'Choose a valid date range.',
  'not-found': 'That booking wasn’t found.',
  failed: 'The receipts download failed. Please try again.',
}

export default async function StatementsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const sp = await searchParams
  const admin = createAdminClient()
  const [{ count: orgCount }, { count: conCount }] = await Promise.all([
    admin.from('payouts').select('id', { count: 'exact', head: true }).eq('organizer_id', user.id),
    admin.from('payouts').select('id', { count: 'exact', head: true }).eq('contractor_id', user.id),
  ])
  const roles: StatementRole[] = [...(orgCount ? ['organizer' as const] : []), ...(conCount ? ['contractor' as const] : [])]
  const as: StatementRole = sp.as === 'contractor' || sp.as === 'organizer' ? sp.as : roles[0] ?? 'organizer'
  const range = defaultRange()
  const from = isDate(sp.from) ? sp.from : range.from
  const to = isDate(sp.to) && sp.to >= from ? sp.to : range.to
  const statements = await buildStatements(admin, await settledApplicationIds(admin, user.id, as, from, to))

  const totals = statements.reduce((t, s) => ({
    pay: t.pay + s.contractorPayCents, reimb: t.reimb + s.contractorReimbursedCents,
    fees: t.fees + s.costs.filter(c => c.kind === 'fee').reduce((x, c) => x + c.cents, 0), cost: t.cost + s.totalCostCents,
  }), { pay: 0, reimb: 0, fees: 0, cost: 0 })
  const qs = new URLSearchParams({ as, from, to }).toString()

  return (
    <div className="min-h-screen bg-slate-50 py-10 px-4">
      <div className="max-w-4xl mx-auto">
        <h1 className="text-3xl font-black text-slate-900 mb-1">Statements</h1>
        <p className="text-slate-600 mb-6">
          {as === 'organizer'
            ? 'What each booking cost you, split into contractor pay, reimbursed expenses and FxD fees, with the receipts. For your bookkeeper or accounting software.'
            : 'Your pay and expense reimbursements for each booking, for your records and taxes.'}
        </p>

        {sp.notice && NOTICES[sp.notice] && (
          <p role="status" className="mb-4 text-sm bg-amber-50 border border-amber-200 text-amber-900 rounded-lg p-3">{NOTICES[sp.notice]}</p>
        )}

        <form className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-wrap items-end gap-3 mb-6">
          {roles.length > 1 && (
            <div>
              <label htmlFor="st-as" className="block text-xs font-bold text-slate-600 mb-1">Show</label>
              <select id="st-as" name="as" defaultValue={as} className="border border-slate-300 rounded-lg px-3 py-2 text-base">
                <option value="organizer">As organizer</option>
                <option value="contractor">As contractor</option>
              </select>
            </div>
          )}
          {roles.length <= 1 && <input type="hidden" name="as" value={as} />}
          <div>
            <label htmlFor="st-from" className="block text-xs font-bold text-slate-600 mb-1">From</label>
            <input id="st-from" type="date" name="from" defaultValue={from} className="border border-slate-300 rounded-lg px-3 py-2 text-base" />
          </div>
          <div>
            <label htmlFor="st-to" className="block text-xs font-bold text-slate-600 mb-1">To</label>
            <input id="st-to" type="date" name="to" defaultValue={to} className="border border-slate-300 rounded-lg px-3 py-2 text-base" />
          </div>
          <button className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-slate-900 hover:bg-slate-800">Show</button>
        </form>

        <div className="bg-white rounded-2xl border border-slate-200 p-5 mb-6">
          <div className="flex flex-wrap justify-between gap-4 items-start">
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-8 gap-y-2 text-sm">
              <div><dt className="text-slate-500">Bookings</dt><dd className="text-xl font-black">{statements.length}</dd></div>
              <div><dt className="text-slate-500">{as === 'organizer' ? 'Contractor pay' : 'Pay'}</dt><dd className="text-xl font-black">{fmt(totals.pay)}</dd></div>
              <div><dt className="text-slate-500">Reimbursed expenses</dt><dd className="text-xl font-black">{fmt(totals.reimb)}</dd></div>
              {as === 'organizer' && <div><dt className="text-slate-500">FxD fees</dt><dd className="text-xl font-black">{fmt(totals.fees)}</dd></div>}
            </dl>
            <div className="flex flex-wrap gap-2">
              <a href={`/api/statements/export?${qs}`} className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-slate-900 hover:bg-slate-800">Download CSV</a>
              <a href={`/api/statements/receipts?${qs}`} className="px-4 py-2 rounded-lg text-sm font-bold text-slate-800 border border-slate-300 hover:bg-slate-50">Download receipts (.zip)</a>
            </div>
          </div>
          <p className="text-xs text-slate-500 mt-3">
            Bookings appear here once pay is released or the booking is cancelled, dated by that day (UTC).
            {as === 'organizer' && ' In the CSV, the Cost rows add up to the Payment rows (card charges minus refunds), so each booking ties to your card statement.'}
            {' '}Receipt files are named to match the CSV&apos;s &ldquo;Receipt file&rdquo; column.
          </p>
        </div>

        {statements.length === 0 ? (
          <p className="text-slate-500 italic">No settled bookings in this range.</p>
        ) : (
          <ul className="bg-white rounded-2xl border border-slate-200 divide-y divide-slate-100">
            {statements.map(s => (
              <li key={s.id} className="p-4 flex flex-wrap justify-between gap-3 items-center">
                <div>
                  <p className="font-bold text-slate-900">{s.jobTitle} <span className="font-normal text-slate-500">at {s.eventTitle}</span></p>
                  <p className="text-sm text-slate-500">
                    {as === 'organizer' ? s.contractorName : s.organizerName} · {s.status === 'cancelled' ? 'Cancelled' : 'Paid'} {s.settledAt ? new Date(s.settledAt).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' }) : ''}
                  </p>
                </div>
                <div className="flex items-center gap-4">
                  <span className="font-black tabular-nums">{fmt(as === 'organizer' ? s.totalCostCents : s.contractorPayCents + s.contractorReimbursedCents)}</span>
                  <Link href={`/statements/${s.id}`} className="text-sm font-bold text-primary hover:underline">Statement</Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
