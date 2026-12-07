'use client'
import { useState } from 'react'
import toast from 'react-hot-toast'

const fmt = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })

/** Contractor dashboard: a no-show report on one of their bookings, with a way to dispute it. */
export default function NoShowNotice({ app, onChanged }: { app: any; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)

  if (app.funding_status === 'disputed') {
    return (
      <p role="status" className="text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
        You disputed the organizer&apos;s no-show report. FxD is reviewing both sides and will follow up by email. Your payment stays held until then.
      </p>
    )
  }

  const open_ = new Date(app.dispute_deadline) > new Date()
  const submit = async () => {
    if (note.trim().length < 10) return toast.error('Tell us what happened (at least a sentence).')
    setSending(true)
    try {
      const res = await fetch('/api/applications/dispute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId: app.id, note }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not send your dispute')
      toast.success('Dispute sent. FxD will review it.')
      onChanged()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-800">
      <p className="font-bold">The organizer reported that you didn&apos;t show up.</p>
      {app.cancel_note && <p className="mt-1">Their note: “{app.cancel_note}”</p>}
      {open_ ? (
        <>
          <p className="mt-1">If that&apos;s wrong, dispute it by <strong>{fmt(app.dispute_deadline)}</strong>. Otherwise the payment is refunded to the organizer.</p>
          {!open ? (
            <button onClick={() => setOpen(true)} className="mt-2 font-bold text-white bg-red-600 hover:bg-red-700 px-3 py-1.5 rounded-lg">
              I was there: dispute
            </button>
          ) : (
            <div className="mt-2 space-y-2">
              <label htmlFor={`dispute-${app.id}`} className="block font-bold">What happened?</label>
              <textarea id={`dispute-${app.id}`} rows={3} maxLength={2000} value={note} onChange={e => setNote(e.target.value)}
                placeholder="When you arrived, who you checked in with, and anything that shows you worked (photos, messages)."
                className="w-full border border-red-200 rounded-lg p-2 text-sm text-slate-900 bg-white" />
              <div className="flex gap-2">
                <button onClick={submit} disabled={sending} className="font-bold text-white bg-red-600 hover:bg-red-700 px-3 py-1.5 rounded-lg disabled:opacity-50">
                  {sending ? 'Sending...' : 'Send dispute'}
                </button>
                <button onClick={() => setOpen(false)} disabled={sending} className="font-bold text-slate-700 px-3 py-1.5">Cancel</button>
              </div>
            </div>
          )}
        </>
      ) : (
        <p className="mt-1">The dispute window has closed. Contact hello@fxdevents.com if you need help.</p>
      )}
    </div>
  )
}
