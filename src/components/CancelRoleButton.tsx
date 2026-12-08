'use client'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { useDialog } from '@/src/utils/useDialog'
import { CANCEL_REASONS, LATE_CANCEL_GRACE_HOURS, LATE_CANCEL_SUMMARY, type CancelReason } from '@/src/config/cancellation'

type Breakdown = {
  fundedCents: number; refundCents: number; feeKeptCents: number; latePayCents: number
  approvedExpenseCents: number; isLate: boolean; graceEndsAt: string | null
}

const usd = (c: number) => `$${(c / 100).toFixed(2)}`

/** Organizer: cancel a hired, funded role (or report a no-show) and see the refund before confirming. */
export default function CancelRoleButton({ applicationId, contractorName, onDone }: {
  applicationId: string
  contractorName: string
  onDone: () => void
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState<CancelReason | ''>('')
  const [note, setNote] = useState('')
  const [preview, setPreview] = useState<Breakdown | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const close = () => { if (!submitting) { setOpen(false); setReason(''); setNote(''); setPreview(null); setPreviewError('') } }
  const dialogRef = useDialog(close, open)

  useEffect(() => {
    if (!open || !reason) return
    let cancelled = false
    setLoadingPreview(true); setPreview(null); setPreviewError('')
    fetch('/api/applications/cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ applicationId, action: 'preview', reason }),
    })
      .then(r => r.json())
      .then(d => { if (!cancelled) { if (d.breakdown) setPreview(d.breakdown); else setPreviewError(d.error || 'Could not calculate the refund.') } })
      .catch(() => { if (!cancelled) setPreviewError('Could not calculate the refund.') })
      .finally(() => { if (!cancelled) setLoadingPreview(false) })
    return () => { cancelled = true }
  }, [open, reason, applicationId])

  const submit = async () => {
    if (!reason || !preview) return
    setSubmitting(true)
    const toastId = toast.loading(reason === 'no_show' ? 'Reporting no-show...' : 'Cancelling and refunding...')
    try {
      const res = await fetch('/api/applications/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId, action: 'cancel', reason, note }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not cancel')
      toast.success(
        reason === 'no_show' ? 'No-show reported. The contractor has 48 hours to respond.'
          : data.refundOk === false ? 'Cancelled. The refund needs a manual step; FxD has been alerted.'
          : 'Cancelled. Your refund is on its way.',
        { id: toastId, duration: 6000 })
      setSubmitting(false)
      close()
      onDone()
    } catch (err: any) {
      toast.error(err.message, { id: toastId })
      setSubmitting(false)
    }
  }

  const noShow = reason === 'no_show'

  return (
    <>
      <button onClick={() => setOpen(true)} className="px-3 py-2 rounded-lg text-sm font-bold text-red-700 bg-red-50 hover:bg-red-100 transition-colors">
        Cancel &amp; refund
      </button>

      {open && (
        <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4" onClick={close}>
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="cancel-role-title" tabIndex={-1}
            className="outline-none bg-white rounded-2xl p-6 sm:p-8 max-w-lg w-full max-h-[90vh] overflow-y-auto text-left"
            onClick={e => e.stopPropagation()}>
            <h2 id="cancel-role-title" className="text-2xl font-black text-primary mb-1">Cancel &amp; refund</h2>
            <p className="text-sm text-slate-500 mb-5">{contractorName}</p>

            <fieldset className="space-y-2 mb-4">
              <legend className="text-sm font-bold text-slate-700 mb-2">What happened?</legend>
              {CANCEL_REASONS.map(r => (
                <label key={r.value} className={`flex gap-3 p-3 rounded-xl border cursor-pointer ${reason === r.value ? 'border-primary bg-slate-50' : 'border-slate-200'}`}>
                  <input type="radio" name="cancel-reason" value={r.value} checked={reason === r.value}
                    onChange={() => setReason(r.value)} className="mt-1" />
                  <span>
                    <span className="block font-bold text-slate-900 text-sm">{r.label}</span>
                    <span className="block text-xs text-slate-500 mt-0.5">{r.help}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {reason && !noShow && <p className="text-xs text-slate-500 mb-4">{LATE_CANCEL_SUMMARY}</p>}

            {reason && (
              <div className="mb-4">
                <label htmlFor="cancel-note" className="block text-sm font-bold text-slate-700 mb-1">
                  Note {noShow ? 'for the contractor and FxD' : 'for the contractor'} <span className="font-normal text-slate-500">(optional)</span>
                </label>
                <textarea id="cancel-note" value={note} onChange={e => setNote(e.target.value)} rows={2} maxLength={1000}
                  className="w-full border border-slate-300 rounded-lg p-2 text-sm"
                  placeholder={noShow ? 'e.g. Didn’t arrive for the 8am call time and didn’t answer calls' : ''} />
              </div>
            )}

            {reason && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 mb-5 text-sm" aria-live="polite">
                {loadingPreview && <p className="text-slate-500">Calculating your refund...</p>}
                {previewError && <p className="text-red-700 font-bold">{previewError}</p>}
                {preview?.graceEndsAt && (
                  <p className="text-green-800 font-bold mb-2">
                    No late-cancellation charge: you hired this contractor less than {LATE_CANCEL_GRACE_HOURS} hours ago.
                    This applies until {new Date(preview.graceEndsAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.
                  </p>
                )}
                {preview && (
                  <dl className="space-y-1">
                    <div className="flex justify-between"><dt className="text-slate-600">You paid</dt><dd className="font-bold">{usd(preview.fundedCents)}</dd></div>
                    {preview.feeKeptCents > 0 && <div className="flex justify-between"><dt className="text-slate-600">Fees not refunded</dt><dd>−{usd(preview.feeKeptCents)}</dd></div>}
                    {preview.latePayCents > 0 && <div className="flex justify-between"><dt className="text-slate-600">Late-cancellation pay to contractor</dt><dd>−{usd(preview.latePayCents)}</dd></div>}
                    {preview.approvedExpenseCents > 0 && <div className="flex justify-between"><dt className="text-slate-600">Approved expenses paid to contractor</dt><dd>−{usd(preview.approvedExpenseCents)}</dd></div>}
                    <div className="flex justify-between border-t border-slate-200 pt-2 mt-2">
                      <dt className="font-bold text-slate-900">{noShow ? 'Refund after 48 hours (if not disputed)' : 'Refund to your card now'}</dt>
                      <dd className="font-black text-green-700">{usd(preview.refundCents)}</dd>
                    </div>
                  </dl>
                )}
              </div>
            )}

            <div className="flex gap-3">
              <button onClick={close} disabled={submitting} className="flex-1 py-3 rounded-xl font-bold border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                Keep booking
              </button>
              <button onClick={submit} disabled={!preview || submitting}
                className="flex-1 py-3 rounded-xl font-bold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50">
                {submitting ? 'Working...' : noShow ? 'Report no-show' : 'Cancel & refund'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
