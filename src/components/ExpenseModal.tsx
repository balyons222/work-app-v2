'use client'

import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { createClient } from '@/src/utils/supabase/client'
import {
  EXPENSE_CATEGORIES, descriptionRequired, expenseCategoryLabel, mileageRateOn, receiptRequired, usd,
} from '@/src/config/expenses'
import { openReceipt } from '@/src/components/ExpenseReviewList'
import { useDialog } from '@/src/utils/useDialog'

// Contractor view: add expenses for a hired job as drafts, then submit them together
// (the organizer gets one notification per submission, not one per expense).
// Receipts upload to the private 'receipts' bucket under the contractor's own folder;
// each draft is created by /api/expenses, which re-checks the allowance and rules
// (and computes mileage from the IRS rate itself).

type Props = {
  application: any      // applications row with jobs ( expense_allowance, expense_categories, expense_notes, title, ... )
  currentUserId: string
  onClose: () => void
}

const STATUS_LABEL: Record<string, string> = { draft: 'Not sent yet', submitted: 'Waiting for review', approved: 'Approved', rejected: 'Not approved' }
const MAX_RECEIPT_BYTES = 10 * 1024 * 1024
const today = () => new Date().toISOString().slice(0, 10)

export default function ExpenseModal({ application, currentUserId, onClose }: Props) {
  const supabase = createClient()
  const job = application.jobs || {}
  const allowanceCents: number = application.funded_expense_cents || 0
  const allowed: string[] = job.expense_categories?.length ? job.expense_categories : EXPENSE_CATEGORIES.map(c => c.value)
  const categories = EXPENSE_CATEGORIES.filter(c => allowed.includes(c.value))
  const isOpen = application.status === 'approved' && application.funding_status === 'funded' && application.payment_status !== 'paid'

  const [expenses, setExpenses] = useState<any[]>([])
  const [rates, setRates] = useState<{ effective_date: string; cents_per_mile: number }[]>([])
  const [category, setCategory] = useState<string>(categories[0]?.value || 'other')
  const [amount, setAmount] = useState('')
  const [miles, setMiles] = useState('')
  const [expenseDate, setExpenseDate] = useState(() => {
    const start = (job.start_date || '').slice(0, 10)
    return start && start <= today() ? start : today()
  })
  const [description, setDescription] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [saving, setSaving] = useState(false)
  const [sending, setSending] = useState(false)

  const load = async () => {
    const { data } = await supabase
      .from('expenses')
      .select('*')
      .eq('application_id', application.id)
      .order('created_at', { ascending: true })
    setExpenses(data || [])
  }
  useEffect(() => {
    load()
    supabase.from('mileage_rates').select('effective_date, cents_per_mile').then(({ data }) => setRates((data as any) || []))
  }, [application.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const claimedCents = expenses
    .filter(e => e.status !== 'rejected')
    .reduce((s, e) => s + (e.status === 'approved' ? (e.approved_cents || 0) : e.amount_cents), 0)
  const remainingCents = Math.max(0, allowanceCents - claimedCents)
  const drafts = expenses.filter(e => e.status === 'draft')
  const draftCents = drafts.reduce((s, e) => s + e.amount_cents, 0)
  const draftCount = drafts.length === 1 ? '1 expense' : `${drafts.length} expenses`

  const isMileage = category === 'mileage'
  const rateCents = isMileage ? mileageRateOn(rates, expenseDate) : null
  const milesNum = parseFloat(miles)
  const amountCents = isMileage
    ? (Number.isFinite(milesNum) && rateCents ? Math.round(milesNum * rateCents) : 0)
    : Math.round((parseFloat(amount) || 0) * 100)
  const needsReceipt = receiptRequired(category)
  const needsDescription = descriptionRequired(category) || isMileage

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (amountCents <= 0) return toast.error(isMileage ? 'Enter the miles driven' : 'Enter the amount spent')
    if (isMileage && !rateCents) return toast.error('No mileage rate is set for that date. Please contact support.')
    if (amountCents > remainingCents) return toast.error(`That’s more than the ${usd(remainingCents)} left in the allowance`)
    if (needsDescription && !description.trim()) {
      return toast.error(isMileage ? 'Describe the trip, e.g. home to venue and back' : 'Describe what this expense was for')
    }
    if (needsReceipt && !file) return toast.error('Attach a photo or PDF of the receipt')
    if (file && file.size > MAX_RECEIPT_BYTES) return toast.error('Receipts can be up to 10 MB')

    setSaving(true)
    const toastId = toast.loading('Adding expense...')
    try {
      let receiptPath: string | null = null
      if (file) {
        const ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '')
        receiptPath = `${currentUserId}/${application.id}/${crypto.randomUUID()}.${ext}`
        const { error: upErr } = await supabase.storage.from('receipts').upload(receiptPath, file, { contentType: file.type })
        if (upErr) throw new Error('Receipt upload failed. Use a photo (JPG, PNG, HEIC) or PDF under 10 MB.')
      }

      const res = await fetch('/api/expenses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'add', applicationId: application.id, category, expenseDate, description, receiptPath,
          ...(isMileage ? { miles: milesNum } : { amount: parseFloat(amount) }),
        }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || 'Could not add expense')

      toast.success('Expense added. Add any others, then submit them for approval.', { id: toastId })
      setAmount(''); setMiles(''); setDescription(''); setFile(null)
      await load()
    } catch (err: any) {
      toast.error(err.message || 'Could not add expense', { id: toastId })
    } finally {
      setSaving(false)
    }
  }

  // Send every draft for approval at once: one notification to the organizer
  const sendForApproval = async () => {
    if (drafts.length === 0) return
    setSending(true)
    const toastId = toast.loading('Submitting expenses...')
    try {
      const res = await fetch('/api/expenses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'submit', applicationId: application.id }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || 'Could not submit expenses')
      toast.success(`${body.submitted === 1 ? 'Expense' : 'Expenses'} submitted. The organizer has been notified.`, { id: toastId })
      await load()
    } catch (err: any) {
      toast.error(err.message || 'Could not submit expenses', { id: toastId })
    } finally {
      setSending(false)
    }
  }

  const close = () => {
    if (drafts.length > 0 && isOpen && !window.confirm(
      `You have ${draftCount} not sent yet. They're saved, but the organizer can't see them until you submit them. Close anyway?`
    )) return
    onClose()
  }

  const withdraw = async (expenseId: string, isDraft: boolean) => {
    if (!window.confirm(isDraft ? 'Remove this expense?' : 'Withdraw this expense?')) return
    const res = await fetch('/api/expenses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'withdraw', expenseId }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return toast.error(body.error || (isDraft ? 'Could not remove' : 'Could not withdraw'))
    toast.success(isDraft ? 'Expense removed' : 'Expense withdrawn')
    load()
  }

  const labelClass = 'block text-xs font-bold text-slate-500 uppercase mb-1'
  const inputClass = 'w-full p-3 bg-slate-50 border rounded-xl'

  const dialogRef = useDialog(close)

  return (
    <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="expense-modal-title" tabIndex={-1} className="outline-none bg-white rounded-2xl p-6 sm:p-8 max-w-lg w-full max-h-[90vh] overflow-y-auto">
        <div className="flex justify-between items-start gap-4 mb-1">
          <h3 id="expense-modal-title" className="text-2xl font-black text-primary">Expenses</h3>
          <button onClick={close} className="text-slate-500 hover:text-slate-600 text-xl leading-none" aria-label="Close">✕</button>
        </div>
        <p className="text-sm text-slate-500 mb-4">{job.title}{job.events?.title ? ` · ${job.events.title}` : ''}</p>

        <div className="bg-slate-50 border rounded-xl p-4 mb-5 text-sm">
          <p className="font-bold text-slate-800">
            Allowance {usd(allowanceCents)} · {usd(remainingCents)} left
          </p>
          <p className="text-slate-500 mt-1">
            Covered: {categories.map(c => c.label).join(', ')}. Every expense needs a receipt, except mileage,
            which is paid per mile at the IRS rate. Add your expenses, then submit them together for approval.
            Approved expenses are paid with your pay for this job.
          </p>
          {job.expense_notes && <p className="text-slate-600 mt-2 whitespace-pre-line">{job.expense_notes}</p>}
        </div>

        {expenses.length > 0 && (
          <ul className="space-y-2 mb-5">
            {expenses.map(e => (
              <li key={e.id} className="border rounded-lg p-3 text-sm">
                <div className="flex justify-between gap-2">
                  <span className="font-bold text-slate-800">
                    {usd(e.amount_cents)} · {expenseCategoryLabel(e.category)}
                    {e.miles ? <span className="font-normal text-slate-500"> ({Number(e.miles)} mi × {Number(e.mileage_rate_cents)}¢)</span> : null}
                  </span>
                  <span className={`text-xs font-bold ${e.status === 'approved' ? 'text-green-600' : e.status === 'rejected' ? 'text-slate-500' : e.status === 'draft' ? 'text-slate-500' : 'text-amber-600'}`}>
                    {STATUS_LABEL[e.status] || e.status}
                    {e.status === 'approved' && e.approved_cents !== e.amount_cents ? ` (${usd(e.approved_cents || 0)})` : ''}
                  </span>
                </div>
                {e.description && <p className="text-slate-600 break-words">{e.description}</p>}
                {e.organizer_note && <p className="text-xs text-slate-500 mt-1">Organizer: {e.organizer_note}</p>}
                <div className="flex gap-3 mt-1">
                  {e.receipt_path && <button onClick={() => openReceipt(e.id)} className="text-xs font-bold text-blue-600 hover:underline">Receipt</button>}
                  {(e.status === 'submitted' || e.status === 'draft') && isOpen && (
                    <button onClick={() => withdraw(e.id, e.status === 'draft')} className="text-xs font-bold text-red-500 hover:underline">
                      {e.status === 'draft' ? 'Remove' : 'Withdraw'}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        {isOpen && drafts.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 mb-5">
            <p className="text-sm text-amber-800 mb-3">
              <span className="font-bold">{draftCount} not sent yet.</span> The organizer can&apos;t see them until you submit.
              Submit before they release your pay: unsent expenses are dropped when pay is released.
            </p>
            <button onClick={sendForApproval} disabled={sending || saving}
              className="w-full bg-primary text-white font-bold py-3 rounded-xl disabled:opacity-50">
              {sending ? 'Submitting...' : `Submit ${draftCount} for approval (${usd(draftCents)})`}
            </button>
          </div>
        )}

        {!isOpen ? (
          <p className="text-sm text-slate-500">This job has been paid out, so expenses are closed.</p>
        ) : remainingCents <= 0 ? (
          <p className="text-sm text-slate-500">You’ve used this job’s full expense allowance.</p>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass} htmlFor="exp-cat">Type</label>
                <select id="exp-cat" value={category} onChange={e => setCategory(e.target.value)} className={inputClass}>
                  {categories.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                </select>
              </div>
              <div>
                <label className={labelClass} htmlFor="exp-date">Date</label>
                <input id="exp-date" type="date" max={today()} value={expenseDate} onChange={e => setExpenseDate(e.target.value)}
                  className={inputClass} required />
              </div>
            </div>

            {isMileage ? (
              <div>
                <label className={labelClass} htmlFor="exp-miles">Miles driven</label>
                <input id="exp-miles" type="number" min={0} step="0.1" value={miles} onChange={e => setMiles(e.target.value)}
                  className={inputClass} required />
                <p className="text-xs text-slate-500 mt-1">
                  {rateCents
                    ? <>IRS rate on that date: {rateCents}¢ per mile{amountCents > 0 ? <> · <span className="font-bold">{usd(amountCents)}</span></> : null}</>
                    : 'No IRS rate is set for that date.'}
                </p>
              </div>
            ) : (
              <div>
                <label className={labelClass} htmlFor="exp-amt">Amount ($)</label>
                <input id="exp-amt" type="number" min={0} step="0.01" max={remainingCents / 100} value={amount}
                  onChange={e => setAmount(e.target.value)} className={inputClass} required />
              </div>
            )}

            <div>
              <label className={labelClass} htmlFor="exp-desc">
                {isMileage ? 'Trip' : 'What was it for?'} {needsDescription ? '(required)' : '(optional)'}
              </label>
              <input id="exp-desc" type="text" maxLength={500} value={description} onChange={e => setDescription(e.target.value)}
                placeholder={isMileage ? 'e.g. Home (Austin) to Zilker Park and back' : 'e.g. Parking at Lot C, 6am–8pm'}
                className={inputClass} />
            </div>

            {needsReceipt && (
              <div>
                <label className={labelClass} htmlFor="exp-file">Receipt (required)</label>
                <input id="exp-file" type="file" accept="image/*,application/pdf" onChange={e => setFile(e.target.files?.[0] || null)}
                  className="w-full text-sm" />
              </div>
            )}

            <button type="submit" disabled={saving}
              className="w-full bg-secondary text-primary font-bold py-3 rounded-xl disabled:opacity-50">
              {saving ? 'Adding...' : drafts.length > 0 ? 'Add another expense' : 'Add expense'}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
