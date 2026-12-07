'use client'
import { useState } from 'react'
import toast from 'react-hot-toast'

const usd = (c: number) => `$${(c / 100).toFixed(2)}`

/**
 * Release held pay.
 * - Hourly: approves `defaultHours` (the contractor's submission, or the hours the organizer logged).
 *   "Adjust" changes the hours; a reason is required when approving fewer than were submitted.
 *   Hours beyond what was paid at hiring are charged to the saved card, or paid through Checkout.
 * - Flat-rate: can pay less than the full rate with a reason; the rest is refunded.
 */
export default function ReleasePayoutButton({ applicationId, rateType, fundedLaborCents, hourlyRate, defaultHours, submittedHours }: {
  applicationId: string
  rateType?: string | null
  fundedLaborCents?: number | null
  hourlyRate?: number | null
  defaultHours?: number | null
  submittedHours?: number | null
}) {
  const hourly = rateType === 'hourly'
  const [isLoading, setIsLoading] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const [amount, setAmount] = useState('')
  const [hours, setHours] = useState(defaultHours != null ? String(defaultHours) : '')
  const [reason, setReason] = useState('')
  const canAdjust = hourly ? defaultHours != null : !!fundedLaborCents

  const payForExtraHours = async (h: number, totalCents?: number) => {
    if (!confirm(`Pay ${totalCents ? usd(totalCents) : 'for the extra hours'} now? You'll go to a secure Stripe page, then come back here and click Release Pay.`)) return
    const res = await fetch('/api/stripe/fund-overtime', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ applicationId, hours: h }),
    })
    const data = await res.json()
    if (data.url) window.location.href = data.url
    else toast.error(data.error || 'Could not start the payment')
  }

  const handleRelease = async () => {
    const payload: Record<string, any> = { applicationId }
    let msg = 'Release pay to the contractor? This cannot be undone.'

    if (hourly && defaultHours != null) {
      const h = Math.round(parseFloat(adjusting ? hours : String(defaultHours)) * 100) / 100
      if (!Number.isFinite(h) || h <= 0) return toast.error('Enter the hours worked.')
      if (submittedHours != null && h < submittedHours && reason.trim().length < 5) {
        setAdjusting(true)
        return toast.error('You’re approving fewer hours than were submitted. Add a short reason; the contractor will see it.')
      }
      payload.hours = h
      if (reason.trim()) payload.adjustReason = reason.trim()
      const extraCents = hourlyRate && fundedLaborCents ? Math.round(hourlyRate * h * 100) - fundedLaborCents : 0
      msg = extraCents > 0
        ? `Approve ${h} hours and release pay? That's ${usd(extraCents)} more labor than you paid at hiring; it will be charged to the card you saved, plus the platform fee. This cannot be undone.`
        : `Approve ${h} hours and release pay? Anything you paid for unused hours is refunded. This cannot be undone.`
    } else if (!hourly && adjusting) {
      const cents = Math.round(parseFloat(amount) * 100)
      if (!Number.isFinite(cents) || cents <= 0) return toast.error('Enter the amount to pay.')
      if (fundedLaborCents && cents > fundedLaborCents) return toast.error(`The most you can pay is ${usd(fundedLaborCents)}.`)
      if (fundedLaborCents && cents < fundedLaborCents && reason.trim().length < 5) return toast.error('Add a short reason. The contractor will see it.')
      payload.amountCents = cents
      payload.adjustReason = reason.trim()
      if (fundedLaborCents && cents < fundedLaborCents) {
        msg = `Pay ${usd(cents)} of ${usd(fundedLaborCents)}? The rest (and its fee) is refunded to you. This cannot be undone.`
      }
    }
    if (!confirm(msg)) return

    setIsLoading(true)
    const toastId = toast.loading('Releasing pay...')
    try {
      const res = await fetch('/api/stripe/payout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json()
      if (data.success) {
        toast.success('Pay released to the contractor!', { id: toastId })
        window.location.reload() // Refresh to show updated paid status
        return
      }
      if (data.code === 'OVERTIME_PAYMENT_NEEDED') {
        toast.dismiss(toastId)
        setIsLoading(false)
        return payForExtraHours(payload.hours, data.totalCents)
      }
      if (data.code === 'REASON_REQUIRED') setAdjusting(true)
      throw new Error(data.error)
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
          {hourly ? (
            <>
              <label htmlFor={`pay-hours-${applicationId}`} className="text-xs font-bold text-slate-700">
                Hours to approve{submittedHours != null ? ` (submitted: ${submittedHours})` : ''}
              </label>
              <input id={`pay-hours-${applicationId}`} type="number" inputMode="decimal" min="0.25" step="0.25" value={hours}
                onChange={e => setHours(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm" />
            </>
          ) : (
            <>
              <label htmlFor={`pay-amount-${applicationId}`} className="text-xs font-bold text-slate-700">
                Amount to pay (up to {usd(fundedLaborCents || 0)})
              </label>
              <input id={`pay-amount-${applicationId}`} type="number" inputMode="decimal" min="0.01" step="0.01" value={amount}
                onChange={e => setAmount(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm" />
            </>
          )}
          <label htmlFor={`pay-reason-${applicationId}`} className="text-xs font-bold text-slate-700">Reason (the contractor sees this)</label>
          <input id={`pay-reason-${applicationId}`} type="text" maxLength={500} value={reason}
            placeholder={hourly ? 'e.g. Our sign-in sheet shows 7 hours' : 'e.g. Left at 2pm instead of 6pm'}
            onChange={e => setReason(e.target.value)} className="border border-slate-300 rounded-lg px-2 py-1.5 text-sm" />
        </div>
      )}
      <div className="flex items-center gap-2">
        {canAdjust && (
          <button type="button" onClick={() => {
            setAdjusting(a => !a)
            if (hourly) setHours(defaultHours != null ? String(defaultHours) : '')
            else setAmount(((fundedLaborCents || 0) / 100).toFixed(2))
          }} className="text-xs font-bold text-slate-600 hover:underline">
            {adjusting ? (hourly ? 'Cancel adjustment' : 'Pay full amount') : (hourly ? 'Adjust hours' : 'Pay a different amount')}
          </button>
        )}
        <button
          onClick={handleRelease}
          disabled={isLoading}
          className="bg-green-700 text-white px-4 py-2 rounded-lg font-bold hover:bg-green-800 disabled:opacity-50 transition-colors"
        >
          {isLoading ? 'Processing...' : hourly && defaultHours != null && !adjusting ? `Approve ${defaultHours} hrs & release` : 'Release Pay'}
        </button>
      </div>
    </div>
  )
}
