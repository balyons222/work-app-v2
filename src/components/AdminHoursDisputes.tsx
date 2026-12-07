'use client'
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import toast from 'react-hot-toast'

export type HoursDisputeRow = {
  id: string
  job_title: string
  event_title: string
  organizer_name: string
  contractor_name: string
  rate_type: string | null
  rate: number | null
  estimated_hours: number | null
  submitted_hours: number | null
  contractor_note: string | null
  organizer_note: string | null
  flagged_at: string | null
}

const fmt = (iso: string | null) => iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—'

/** Admin: decide submissions an organizer reported a problem with. */
export default function AdminHoursDisputes({ rows }: { rows: HoursDisputeRow[] }) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)
  const [hours, setHours] = useState<Record<string, string>>({})
  const [amount, setAmount] = useState<Record<string, string>>({})
  const [note, setNote] = useState<Record<string, string>>({})

  const send = async (row: HoursDisputeRow, decision: 'release' | 'return') => {
    const hourly = row.rate_type === 'hourly'
    const h = hours[row.id] ?? String(row.submitted_hours ?? '')
    const body: Record<string, any> = { applicationId: row.id, decision, note: note[row.id] || undefined }
    if (decision === 'release') {
      if (hourly) body.hours = parseFloat(h)
      else if (amount[row.id]) body.amountCents = Math.round(parseFloat(amount[row.id]) * 100)
      if (!confirm(hourly ? `Release pay at ${body.hours} hours?` : `Release ${body.amountCents ? `$${(body.amountCents / 100).toFixed(2)}` : 'the full rate'}?`)) return
    } else if (!confirm('Hand this back to the organizer with a new review window?')) return

    setBusy(row.id)
    try {
      const res = await fetch('/api/admin/hours', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed')
      toast.success(decision === 'release' ? 'Pay released.' : 'Returned to the organizer.')
      router.refresh()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 mb-8">
      <h2 className="text-xl font-black text-gray-900 mb-1">Disputed hours</h2>
      <p className="text-sm text-gray-500 mb-4">An organizer reported a problem with a contractor&apos;s submission. Auto-release is paused until you decide.</p>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 italic">None right now.</p>
      ) : (
        <ul className="space-y-4">
          {rows.map(r => {
            const hourly = r.rate_type === 'hourly'
            return (
              <li key={r.id} className="border border-gray-200 rounded-xl p-4">
                <p className="font-bold text-gray-900 mb-2">{r.job_title} <span className="font-normal text-gray-500">at {r.event_title}</span></p>
                <dl className="text-sm grid sm:grid-cols-[10rem_1fr] gap-x-3 gap-y-1">
                  <dt className="text-gray-500">Organizer</dt><dd>{r.organizer_name}</dd>
                  <dt className="text-gray-500">Contractor</dt><dd>{r.contractor_name}</dd>
                  <dt className="text-gray-500">Pay</dt><dd>${r.rate}{hourly ? `/hr, ${r.estimated_hours ?? '—'} hrs estimated` : ' flat'}</dd>
                  <dt className="text-gray-500">Submitted</dt><dd>{hourly ? `${r.submitted_hours} hours` : 'Job complete'}</dd>
                  <dt className="text-gray-500">Contractor&apos;s note</dt><dd>{r.contractor_note || '(none)'}</dd>
                  <dt className="text-gray-500">Organizer&apos;s report</dt><dd>{r.organizer_note} <span className="text-gray-500">({fmt(r.flagged_at)})</span></dd>
                </dl>
                <div className="flex flex-wrap items-end gap-2 mt-3">
                  {hourly ? (
                    <div>
                      <label htmlFor={`ah-${r.id}`} className="block text-xs font-bold text-gray-600">Hours to pay</label>
                      <input id={`ah-${r.id}`} type="number" step="0.25" min="0.25" className="w-24 border border-gray-300 rounded-lg px-2 py-1.5 text-sm"
                        value={hours[r.id] ?? String(r.submitted_hours ?? '')} onChange={e => setHours(h => ({ ...h, [r.id]: e.target.value }))} />
                    </div>
                  ) : (
                    <div>
                      <label htmlFor={`aa-${r.id}`} className="block text-xs font-bold text-gray-600">Amount (blank = full rate)</label>
                      <input id={`aa-${r.id}`} type="number" step="0.01" min="0.01" className="w-28 border border-gray-300 rounded-lg px-2 py-1.5 text-sm"
                        value={amount[r.id] ?? ''} onChange={e => setAmount(a => ({ ...a, [r.id]: e.target.value }))} />
                    </div>
                  )}
                  <div className="flex-1 min-w-48">
                    <label htmlFor={`an-${r.id}`} className="block text-xs font-bold text-gray-600">Note to the contractor</label>
                    <input id={`an-${r.id}`} type="text" maxLength={500} className="w-full border border-gray-300 rounded-lg px-2 py-1.5 text-sm"
                      value={note[r.id] ?? ''} onChange={e => setNote(n => ({ ...n, [r.id]: e.target.value }))} />
                  </div>
                  <button onClick={() => send(r, 'release')} disabled={busy === r.id}
                    className="px-3 py-2 text-sm font-bold text-white bg-green-700 hover:bg-green-800 rounded-lg disabled:opacity-50">Release pay</button>
                  <button onClick={() => send(r, 'return')} disabled={busy === r.id}
                    className="px-3 py-2 text-sm font-bold text-gray-800 bg-gray-100 hover:bg-gray-200 rounded-lg disabled:opacity-50">Return to organizer</button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
