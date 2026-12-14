'use client'
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import toast from 'react-hot-toast'

export type FailedPayoutRow = {
  id: string
  job_title: string
  event_title: string
  organizer_name: string
  contractor_name: string
  amount_cents: number
  approved_hours: number | null
  amount_cents_requested: number | null
  adjust_reason: string | null
  stripe_code: string | null
  stripe_message: string | null
  attempted_by: string | null
  last_failed_at: string
  attempts: number
}

const fmt = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`

/** Admin: payouts Stripe refused. Retry sends the same hours/amount the organizer (or auto-release) approved. */
export default function AdminFailedPayouts({ rows }: { rows: FailedPayoutRow[] }) {
  const router = useRouter()
  const [busy, setBusy] = useState<string | null>(null)

  const retry = async (r: FailedPayoutRow) => {
    const what = r.approved_hours != null ? `${r.approved_hours} hours` : r.amount_cents_requested != null ? usd(r.amount_cents_requested) : 'the full rate'
    if (!confirm(`Send ${r.contractor_name}'s pay for "${r.job_title}" (${what}) now? Make sure the funds show as available in Stripe first.`)) return
    setBusy(r.id)
    try {
      const body: Record<string, any> = { applicationId: r.id, decision: 'release', note: r.adjust_reason || '' }
      if (r.approved_hours != null) body.hours = r.approved_hours
      if (r.amount_cents_requested != null) body.amountCents = r.amount_cents_requested
      const res = await fetch('/api/admin/hours', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed')
      toast.success('Pay sent to the contractor.')
      router.refresh()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  if (rows.length === 0) return null
  return (
    <section className="bg-white rounded-2xl shadow-sm border-2 border-red-200 p-6 mb-8">
      <h2 className="text-xl font-black text-gray-900 mb-1">Failed payouts</h2>
      <p className="text-sm text-gray-500 mb-4">
        Stripe refused to send these contractors their pay. For &ldquo;balance_insufficient&rdquo;, add funds in Stripe
        (Balances → Add to balance) and wait until they show as available, then retry.
      </p>
      <ul className="space-y-4">
        {rows.map(r => (
          <li key={r.id} className="border border-gray-200 rounded-xl p-4">
            <p className="font-bold text-gray-900 mb-2">{r.job_title} <span className="font-normal text-gray-500">at {r.event_title}</span></p>
            <dl className="text-sm grid sm:grid-cols-[10rem_1fr] gap-x-3 gap-y-1">
              <dt className="text-gray-500">Contractor</dt><dd>{r.contractor_name}</dd>
              <dt className="text-gray-500">Organizer</dt><dd>{r.organizer_name}</dd>
              <dt className="text-gray-500">Amount</dt><dd>{usd(r.amount_cents)}{r.approved_hours != null ? ` (${r.approved_hours} hours)` : ''}</dd>
              {r.adjust_reason && (<><dt className="text-gray-500">Organizer&apos;s note</dt><dd>{r.adjust_reason}</dd></>)}
              <dt className="text-gray-500">Stripe error</dt><dd><span className="font-mono">{r.stripe_code || 'unknown'}</span>{r.stripe_message ? `: ${r.stripe_message}` : ''}</dd>
              <dt className="text-gray-500">Last attempt</dt><dd>{fmt(r.last_failed_at)} by {r.attempted_by || 'unknown'}{r.attempts > 1 ? ` (${r.attempts} attempts)` : ''}</dd>
            </dl>
            <div className="flex flex-wrap gap-2 mt-3">
              <button onClick={() => retry(r)} disabled={busy === r.id}
                className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50">
                {busy === r.id ? 'Sending…' : 'Retry payout'}
              </button>
              <Link href={`/admin/evidence/${r.id}`} className="px-4 py-2 rounded-lg text-sm font-bold text-slate-700 border border-slate-300 hover:bg-slate-50">
                Evidence record
              </Link>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
