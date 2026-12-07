'use client'
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import toast from 'react-hot-toast'

export type NoShowRow = {
  id: string
  status: 'no_show_reported' | 'disputed'
  job_title: string
  event_title: string
  organizer_name: string
  contractor_name: string
  organizer_note: string | null
  contractor_note: string | null
  reported_at: string | null
  dispute_deadline: string | null
}

const fmt = (iso: string | null) => iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—'

/** Admin: decide disputed no-shows (and see reports still inside their dispute window). */
export default function AdminNoShowDisputes({ rows }: { rows: NoShowRow[] }) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)

  const decide = async (row: NoShowRow, decision: 'refund' | 'dismiss') => {
    const msg = decision === 'refund'
      ? `Uphold the no-show and refund the organizer in full for "${row.job_title}"?`
      : `Close the no-show report for "${row.job_title}"? The payment goes back to held and the organizer releases it as usual.`
    if (!confirm(msg)) return
    setBusy(row.id)
    try {
      const res = await fetch('/api/admin/no-show', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId: row.id, decision }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed')
      toast.success(decision === 'refund' ? (data.refundOk === false ? 'Refund failed: check your email for the manual steps.' : 'Refunded.') : 'Report closed.')
      router.refresh()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 mb-8">
      <h2 className="text-xl font-black text-gray-900 mb-1">No-show reports</h2>
      <p className="text-sm text-gray-500 mb-4">Disputed reports wait for your decision. Undisputed ones refund automatically when their window closes.</p>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 italic">None right now.</p>
      ) : (
        <ul className="space-y-4">
          {rows.map(r => (
            <li key={r.id} className="border border-gray-200 rounded-xl p-4">
              <div className="flex flex-wrap justify-between gap-2 mb-2">
                <p className="font-bold text-gray-900">{r.job_title} <span className="font-normal text-gray-500">at {r.event_title}</span></p>
                <span className={`text-xs font-bold px-2 py-1 rounded-lg ${r.status === 'disputed' ? 'bg-amber-50 text-amber-800' : 'bg-slate-100 text-slate-600'}`}>
                  {r.status === 'disputed' ? 'Disputed: needs decision' : `Window closes ${fmt(r.dispute_deadline)}`}
                </span>
              </div>
              <dl className="text-sm grid sm:grid-cols-[10rem_1fr] gap-x-3 gap-y-1">
                <dt className="text-gray-500">Organizer</dt><dd>{r.organizer_name}</dd>
                <dt className="text-gray-500">Contractor</dt><dd>{r.contractor_name}</dd>
                <dt className="text-gray-500">Reported</dt><dd>{fmt(r.reported_at)}</dd>
                <dt className="text-gray-500">Organizer&apos;s note</dt><dd>{r.organizer_note || '(none)'}</dd>
                {r.status === 'disputed' && (<><dt className="text-gray-500">Contractor&apos;s response</dt><dd>{r.contractor_note}</dd></>)}
              </dl>
              <div className="flex flex-wrap gap-2 mt-3">
                <button onClick={() => decide(r, 'refund')} disabled={busy === r.id}
                  className="px-3 py-2 text-sm font-bold text-white bg-red-600 hover:bg-red-700 rounded-lg disabled:opacity-50">
                  No-show stands: refund organizer
                </button>
                <button onClick={() => decide(r, 'dismiss')} disabled={busy === r.id}
                  className="px-3 py-2 text-sm font-bold text-gray-800 bg-gray-100 hover:bg-gray-200 rounded-lg disabled:opacity-50">
                  Contractor showed: close report
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
