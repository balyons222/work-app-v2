'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import toast from 'react-hot-toast'

// /admin: approve or deny expense cap requests, and keep the IRS mileage rate current.

type CapRequest = {
  id: string
  requested_allowance: number
  reason: string
  created_at: string
  default_cap: number
  job_title: string
  event_title: string
  organizer_name: string
  labor: number
}
type Rate = { effective_date: string; cents_per_mile: number; source: string | null }

async function post(body: object) {
  const res = await fetch('/api/admin/expense-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Something went wrong')
}

export default function AdminExpenseSettings({ requests, rates }: { requests: CapRequest[]; rates: Rate[] }) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)
  const [effectiveDate, setEffectiveDate] = useState('')
  const [cents, setCents] = useState('')
  const [source, setSource] = useState('')

  const decide = async (r: CapRequest, decision: 'approve' | 'deny') => {
    let note = ''
    if (decision === 'deny') {
      const input = window.prompt('Reason (shared with the organizer, optional):')
      if (input === null) return
      note = input
    }
    setBusy(r.id)
    try {
      await post({ action: 'decide_cap', requestId: r.id, decision, note })
      toast.success(decision === 'approve' ? 'Approved and applied to the role' : 'Denied')
      router.refresh()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  const addRate = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy('rate')
    try {
      await post({ action: 'add_rate', effectiveDate, centsPerMile: cents, source })
      toast.success('Mileage rate saved')
      setEffectiveDate(''); setCents(''); setSource('')
      router.refresh()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-8 mb-10">
      <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6">
        <h2 className="text-xl font-black text-gray-900 mb-1">Expense cap requests</h2>
        <p className="text-sm text-gray-500 mb-4">
          Organizers asking for an allowance above the standard cap (greater of $150 or 50% of the role’s labor).
          Watch for allowances close to or above the pay itself.
        </p>
        {requests.length === 0 ? (
          <p className="text-sm text-gray-500">No pending requests.</p>
        ) : (
          <ul className="space-y-3">
            {requests.map(r => (
              <li key={r.id} className="border rounded-xl p-4">
                <div className="flex flex-wrap justify-between gap-2">
                  <div>
                    <p className="font-bold text-gray-900">
                      ${Number(r.requested_allowance).toFixed(2)} for {r.job_title}
                      <span className="font-normal text-gray-500"> · {r.event_title}</span>
                    </p>
                    <p className="text-sm text-gray-500">
                      {r.organizer_name} · labor ${r.labor.toFixed(2)} · standard cap ${r.default_cap.toFixed(2)} ·{' '}
                      requested {new Date(r.created_at).toLocaleDateString()}
                    </p>
                    <p className="text-sm text-gray-700 mt-2 whitespace-pre-line">{r.reason}</p>
                  </div>
                  <div className="flex items-start gap-2">
                    <button disabled={busy === r.id} onClick={() => decide(r, 'approve')}
                      className="px-3 py-1.5 text-sm font-bold text-white bg-green-700 rounded-lg disabled:opacity-50">Approve</button>
                    <button disabled={busy === r.id} onClick={() => decide(r, 'deny')}
                      className="px-3 py-1.5 text-sm font-bold text-red-700 bg-red-50 rounded-lg disabled:opacity-50">Deny</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6">
        <h2 className="text-xl font-black text-gray-900 mb-1">IRS mileage rate</h2>
        <p className="text-sm text-gray-500 mb-4">
          Mileage claims use the business rate in effect on the day driven. When the IRS announces a new rate,
          add it here with its effective date (see irs.gov/tax-professionals/standard-mileage-rates).
        </p>
        <table className="w-full text-sm mb-4">
          <thead>
            <tr className="text-left text-gray-500 uppercase text-xs">
              <th className="py-1">Effective</th><th className="py-1">Cents / mile</th><th className="py-1">Source</th>
            </tr>
          </thead>
          <tbody>
            {rates.map(r => (
              <tr key={r.effective_date} className="border-t">
                <td className="py-2">{r.effective_date}</td>
                <td className="py-2 font-bold">{Number(r.cents_per_mile)}¢</td>
                <td className="py-2 text-gray-500">{r.source || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <form onSubmit={addRate} className="flex flex-wrap items-end gap-3">
          <label className="text-xs font-bold text-gray-500 uppercase">Effective date
            <input type="date" value={effectiveDate} onChange={e => setEffectiveDate(e.target.value)} required
              className="block mt-1 p-2 border rounded-lg text-sm font-normal normal-case" />
          </label>
          <label className="text-xs font-bold text-gray-500 uppercase">Cents per mile
            <input type="number" step="0.1" min="1" value={cents} onChange={e => setCents(e.target.value)} required placeholder="76"
              className="block mt-1 p-2 border rounded-lg text-sm font-normal w-28" />
          </label>
          <label className="text-xs font-bold text-gray-500 uppercase flex-1 min-w-[12rem]">Source
            <input type="text" value={source} onChange={e => setSource(e.target.value)} placeholder="IRS Notice 2027-xx"
              className="block mt-1 p-2 border rounded-lg text-sm font-normal normal-case w-full" />
          </label>
          <button disabled={busy === 'rate'} className="px-4 py-2 text-sm font-bold text-white bg-gray-900 rounded-lg disabled:opacity-50">
            Save rate
          </button>
        </form>
      </section>
    </div>
  )
}
