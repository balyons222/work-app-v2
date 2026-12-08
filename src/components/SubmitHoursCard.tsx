'use client'
import { useState } from 'react'
import toast from 'react-hot-toast'
import { HOURS_REVIEW_WINDOW_HOURS, hoursOpenAt } from '@/src/config/hours'

const fmt = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })

/**
 * Contractor dashboard, on a funded booking: submit hours (hourly) or mark the job complete (flat-rate)
 * once the role is over. Shows the review deadline after submitting.
 */
export default function SubmitHoursCard({ app, onChanged }: { app: any; onChanged: () => void }) {
  const job = app.jobs || {}
  const hourly = job.rate_type === 'hourly'
  const [open, setOpen] = useState(false)
  const [hours, setHours] = useState(app.submitted_hours != null ? String(app.submitted_hours) : String(job.estimated_hours ?? ''))
  const [note, setNote] = useState(app.hours_note || '')
  const [sending, setSending] = useState(false)

  const opens = hoursOpenAt(job)
  if (opens && new Date() < opens) {
    return (
      <p className="mt-2 text-xs text-slate-500">
        After the job, you&apos;ll {hourly ? 'submit your hours' : 'mark it complete'} here (from {fmt(opens.toISOString())}).
      </p>
    )
  }

  if (app.hours_flagged_at) {
    return (
      <p role="status" className="mt-2 text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
        The organizer reported a problem with your {hourly ? 'hours' : 'submission'}{app.hours_flag_note ? `: “${app.hours_flag_note}”` : ''}. FxD is reviewing it and will contact you. Your pay stays held until then.
      </p>
    )
  }

  const submit = async () => {
    setSending(true)
    try {
      const res = await fetch('/api/hours', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId: app.id, action: 'submit', hours: hourly ? parseFloat(hours) : undefined, note }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not submit')
      toast.success(hourly ? 'Hours submitted. The organizer has been notified.' : 'Marked complete. The organizer has been notified.')
      setOpen(false)
      onChanged()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setSending(false)
    }
  }

  const form = (
    <div className="mt-2 space-y-2 text-left">
      {hourly && (
        <>
          <label htmlFor={`hours-${app.id}`} className="block text-xs font-bold text-slate-700">Hours worked (estimate: {job.estimated_hours ?? '—'})</label>
          <input id={`hours-${app.id}`} type="number" inputMode="decimal" min="0.25" step="0.25" value={hours}
            onChange={e => setHours(e.target.value)} className="w-32 border border-slate-300 rounded-lg px-2 py-1.5 text-sm" />
        </>
      )}
      <label htmlFor={`hours-note-${app.id}`} className="block text-xs font-bold text-slate-700">Note for the organizer <span className="font-normal text-slate-500">(optional)</span></label>
      <textarea id={`hours-note-${app.id}`} rows={2} maxLength={1000} value={note} onChange={e => setNote(e.target.value)}
        placeholder={hourly ? 'e.g. Stayed 2 extra hours for load-out, approved by the site lead' : ''}
        className="w-full border border-slate-300 rounded-lg p-2 text-sm" />
      <div className="flex gap-2">
        <button onClick={submit} disabled={sending} className="text-xs font-bold text-primary bg-secondary hover:opacity-90 px-3 py-2 rounded-lg disabled:opacity-50">
          {sending ? 'Sending...' : hourly ? 'Submit hours' : 'Mark complete'}
        </button>
        <button onClick={() => setOpen(false)} disabled={sending} className="text-xs font-bold text-slate-700 px-3 py-2">Cancel</button>
      </div>
    </div>
  )

  if (app.hours_submitted_at) {
    return (
      <div className="mt-2 text-xs bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-slate-700">
        <p className="font-bold">
          {hourly ? `You submitted ${app.submitted_hours} hours` : 'You marked this job complete'} on {fmt(app.hours_submitted_at)}.
        </p>
        <p className="mt-1">
          The organizer can approve or adjust it. If they don&apos;t respond, your pay is released automatically after {fmt(app.auto_release_at)}.
        </p>
        {!open
          ? <button onClick={() => setOpen(true)} className="mt-1 font-bold text-secondary-ink hover:underline">Change submission</button>
          : form}
      </div>
    )
  }

  return (
    <div className="mt-2 text-xs bg-secondary/10 border border-secondary/30 rounded-lg px-3 py-2 text-slate-700">
      <p className="font-bold text-primary">{hourly ? 'Done working? Submit your hours.' : 'Done? Mark the job complete.'}</p>
      <p className="mt-1">The organizer then has {HOURS_REVIEW_WINDOW_HOURS} hours to review. If they don&apos;t respond, your pay is released automatically.</p>
      {!open
        ? <button onClick={() => setOpen(true)} className="mt-2 font-bold text-primary bg-secondary hover:opacity-90 px-3 py-2 rounded-lg">{hourly ? 'Submit hours' : 'Mark complete'}</button>
        : form}
    </div>
  )
}
