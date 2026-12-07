'use client'
import { useState } from 'react'
import toast from 'react-hot-toast'

/** Organizer: dispute a contractor's submitted hours / completion. Pauses auto-release; FxD reviews. */
export default function ReportHoursProblem({ applicationId, onDone }: { applicationId: string; onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)

  const submit = async () => {
    if (note.trim().length < 10) return toast.error('Tell us what’s wrong (for example, the hours you recorded).')
    setSending(true)
    try {
      const res = await fetch('/api/hours', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId, action: 'flag', note }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not send')
      toast.success('Reported. Auto-release is paused and FxD will review it.')
      setOpen(false)
      onDone()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setSending(false)
    }
  }

  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="text-xs font-bold text-red-700 hover:underline">
        Report a problem
      </button>
    )
  }
  return (
    <div className="w-72 max-w-full bg-red-50 border border-red-200 rounded-lg p-3 text-left">
      <label htmlFor={`flag-${applicationId}`} className="block text-xs font-bold text-red-800 mb-1">What’s wrong with the submission?</label>
      <p className="text-[11px] text-red-800 mb-2">If you just disagree with the hours, use “Adjust hours” instead. Report a problem when you need FxD to step in.</p>
      <textarea id={`flag-${applicationId}`} rows={3} maxLength={1000} value={note} onChange={e => setNote(e.target.value)}
        className="w-full border border-red-200 rounded-lg p-2 text-sm bg-white" />
      <div className="flex gap-2 mt-2">
        <button onClick={submit} disabled={sending} className="text-xs font-bold text-white bg-red-600 hover:bg-red-700 px-3 py-1.5 rounded-lg disabled:opacity-50">
          {sending ? 'Sending...' : 'Send to FxD'}
        </button>
        <button onClick={() => setOpen(false)} disabled={sending} className="text-xs font-bold text-slate-700 px-3 py-1.5">Cancel</button>
      </div>
    </div>
  )
}
