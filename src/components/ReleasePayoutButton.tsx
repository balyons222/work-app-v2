'use client'
import { useState } from 'react'
import toast from 'react-hot-toast'

/**
 * Release held pay. For flat-rate roles the organizer can pay less than the full rate
 * (e.g. the contractor left early); the rest is refunded and the contractor sees the reason.
 */
export default function ReleasePayoutButton({ applicationId, rateType, fundedLaborCents }: {
  applicationId: string
  rateType?: string | null
  fundedLaborCents?: number | null
}) {
  const [isLoading, setIsLoading] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const canAdjust = rateType !== 'hourly' && !!fundedLaborCents

  const handleRelease = async () => {
    let amountCents: number | undefined
    if (adjusting) {
      amountCents = Math.round(parseFloat(amount) * 100)
      if (!Number.isFinite(amountCents) || amountCents <= 0) return toast.error('Enter the amount to pay.')
      if (fundedLaborCents && amountCents > fundedLaborCents) return toast.error(`The most you can pay is $${(fundedLaborCents / 100).toFixed(2)}.`)
      if (fundedLaborCents && amountCents < fundedLaborCents && reason.trim().length < 5) return toast.error('Add a short reason. The contractor will see it.')
    }
    const msg = amountCents && fundedLaborCents && amountCents < fundedLaborCents
      ? `Pay $${(amountCents / 100).toFixed(2)} of $${(fundedLaborCents / 100).toFixed(2)}? The rest (and its fee) is refunded to you. This cannot be undone.`
      : 'Release pay to the contractor? This cannot be undone.'
    if (!confirm(msg)) return

    setIsLoading(true)
    const toastId = toast.loading('Releasing pay...')
    try {
      const res = await fetch('/api/stripe/payout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId, ...(amountCents ? { amountCents, adjustReason: reason } : {}) }),
      })
      const data = await res.json()
      if (data.success) {
        toast.success('Pay released to the contractor!', { id: toastId })
        window.location.reload() // Refresh to show updated paid status
      } else {
        throw new Error(data.error)
      }
    } catch (error: any) {
      toast.error(error.message || 'Failed to release funds', { id: toastId })
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      {adjusting && (
        <div className="flex flex-col gap-2 w-64 max-w-full bg-slate-50 border border-slate-200 rounded-lg p-3">
          <label htmlFor={`pay-amount-${applicationId}`} className="text-xs font-bold text-slate-700">
            Amount to pay (up to ${((fundedLaborCents || 0) / 100).toFixed(2)})
          </label>
          <input id={`pay-amount-${applicationId}`} type="number" inputMode="decimal" min="0.01" step="0.01" value={amount}
            onChange={e => setAmount(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm" />
          <label htmlFor={`pay-reason-${applicationId}`} className="text-xs font-bold text-slate-700">Reason (the contractor sees this)</label>
          <input id={`pay-reason-${applicationId}`} type="text" maxLength={500} value={reason} placeholder="e.g. Left at 2pm instead of 6pm"
            onChange={e => setReason(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm" />
        </div>
      )}
      <div className="flex items-center gap-2">
        {canAdjust && (
          <button type="button" onClick={() => { setAdjusting(a => !a); setAmount(((fundedLaborCents || 0) / 100).toFixed(2)) }}
            className="text-xs font-bold text-slate-600 hover:underline">
            {adjusting ? 'Pay full amount' : 'Pay a different amount'}
          </button>
        )}
        <button
          onClick={handleRelease}
          disabled={isLoading}
          className="bg-green-700 text-white px-4 py-2 rounded-lg font-bold hover:bg-green-800 disabled:opacity-50 transition-colors"
        >
          {isLoading ? 'Processing...' : 'Release Pay'}
        </button>
      </div>
    </div>
  )
}
