'use client'

import { useState } from 'react'
import toast from 'react-hot-toast'
import { expenseCategoryLabel, usd } from '@/src/config/expenses'

// Organizer view of one hire's expense claims: open receipts, approve (full or partial) or reject.
// Decisions go through /api/expenses; money moves only when pay is released.

type Props = {
  expenses: any[]
  allowanceCents: number
  editable: boolean   // false once paid out (or not funded)
  onChanged: () => void
}

const STATUS_STYLE: Record<string, string> = {
  submitted: 'bg-amber-50 text-amber-700 border-amber-200',
  approved: 'bg-green-50 text-green-700 border-green-200',
  rejected: 'bg-slate-100 text-slate-500 border-slate-200',
}
const STATUS_LABEL: Record<string, string> = { submitted: 'Needs review', approved: 'Approved', rejected: 'Rejected' }

export async function openReceipt(expenseId: string) {
  // Open the tab first so pop-up blockers allow it, then point it at the signed link
  const tab = window.open('', '_blank')
  try {
    const res = await fetch(`/api/expenses?id=${encodeURIComponent(expenseId)}`)
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.url) throw new Error(body.error || 'Could not open receipt')
    if (tab) tab.location.href = body.url
    else window.location.href = body.url
  } catch (err: any) {
    tab?.close()
    toast.error(err.message || 'Could not open receipt')
  }
}

export default function ExpenseReviewList({ expenses, allowanceCents, editable, onChanged }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [partial, setPartial] = useState('')

  const approvedCents = expenses.filter(e => e.status === 'approved').reduce((s, e) => s + (e.approved_cents || 0), 0)
  const pending = expenses.filter(e => e.status === 'submitted').length

  const decide = async (expense: any, decision: 'approve' | 'reject', approvedAmount?: string) => {
    let note: string | undefined
    if (decision === 'reject') {
      const input = window.prompt('Reason for rejecting (shared with the contractor, optional):')
      if (input === null) return
      note = input
    }
    setBusy(expense.id)
    try {
      const res = await fetch('/api/expenses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'decide', expenseId: expense.id, decision, approvedAmount, note }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || 'Could not save')
      toast.success(decision === 'approve' ? 'Expense approved' : 'Expense rejected')
      setEditing(null)
      onChanged()
    } catch (err: any) {
      toast.error(err.message || 'Could not save')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="border-t border-slate-100 px-4 py-3 bg-slate-50/60 rounded-b-xl">
      <div className="flex flex-wrap justify-between items-center gap-2 mb-2">
        <p className="text-xs font-black uppercase tracking-widest text-slate-500">
          🧾 Expenses {pending > 0 && <span className="ml-1 text-amber-700">({pending} to review)</span>}
        </p>
        <p className="text-xs text-slate-500">
          Approved {usd(approvedCents)} of {usd(allowanceCents)} allowance
        </p>
      </div>

      <ul className="space-y-2">
        {expenses.map(e => (
          <li key={e.id} className="bg-white border rounded-lg p-3 text-sm">
            <div className="flex flex-wrap justify-between items-start gap-2">
              <div className="min-w-0">
                <p className="font-bold text-slate-800">
                  {usd(e.amount_cents)} · {expenseCategoryLabel(e.category)}
                  {e.status === 'approved' && e.approved_cents !== e.amount_cents && (
                    <span className="font-normal text-slate-500"> (approved {usd(e.approved_cents || 0)})</span>
                  )}
                </p>
                {(e.expense_date || e.miles) && (
                  <p className="text-xs text-slate-500">
                    {e.expense_date ? new Date(`${e.expense_date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC' }) : ''}
                    {e.miles ? `${e.expense_date ? ' · ' : ''}${Number(e.miles)} miles × ${Number(e.mileage_rate_cents)}¢ (IRS rate)` : ''}
                  </p>
                )}
                {e.description && <p className="text-slate-600 break-words">{e.description}</p>}
                {e.organizer_note && <p className="text-xs text-slate-500 mt-1">Your note: {e.organizer_note}</p>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {e.receipt_path && (
                  <button onClick={() => openReceipt(e.id)} className="text-xs font-bold text-blue-600 hover:underline">View receipt</button>
                )}
                <span className={`text-[11px] font-bold border px-2 py-0.5 rounded ${STATUS_STYLE[e.status] || ''}`}>
                  {STATUS_LABEL[e.status] || e.status}
                </span>
              </div>
            </div>

            {editable && (
              <div className="flex flex-wrap items-center gap-2 mt-2">
                {editing === e.id ? (
                  <>
                    <span className="text-xs text-slate-500">Approve $</span>
                    <input type="number" min={0} step="0.01" value={partial} onChange={ev => setPartial(ev.target.value)}
                      className="w-24 p-1.5 border rounded text-sm" aria-label="Amount to approve" />
                    <button disabled={busy === e.id} onClick={() => decide(e, 'approve', partial)}
                      className="px-3 py-1 text-xs font-bold text-white bg-green-600 rounded disabled:opacity-50">Save</button>
                    <button onClick={() => setEditing(null)} className="px-2 py-1 text-xs font-bold text-slate-400">Cancel</button>
                  </>
                ) : (
                  <>
                    {e.status !== 'approved' && (
                      <button disabled={busy === e.id} onClick={() => decide(e, 'approve')}
                        className="px-3 py-1 text-xs font-bold text-white bg-green-600 rounded hover:bg-green-700 disabled:opacity-50">
                        Approve {usd(e.amount_cents)}
                      </button>
                    )}
                    <button disabled={busy === e.id} onClick={() => { setEditing(e.id); setPartial(((e.approved_cents ?? e.amount_cents) / 100).toFixed(2)) }}
                      className="px-3 py-1 text-xs font-bold text-slate-600 bg-slate-100 rounded hover:bg-slate-200 disabled:opacity-50">
                      {e.status === 'approved' ? 'Change amount' : 'Approve part'}
                    </button>
                    {e.status !== 'rejected' && (
                      <button disabled={busy === e.id} onClick={() => decide(e, 'reject')}
                        className="px-3 py-1 text-xs font-bold text-red-500 bg-red-50 rounded hover:bg-red-100 disabled:opacity-50">
                        Reject
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {editable && pending > 0 && (
        <p className="text-xs text-amber-700 mt-2">Review these before releasing pay. Approved expenses are paid with the labor.</p>
      )}
    </div>
  )
}
