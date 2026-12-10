'use client'

/** Opens the browser's print dialog (choose "Save as PDF" to upload the record to Stripe). */
export default function PrintButton({ label = 'Print / Save as PDF' }: { label?: string }) {
  return (
    <button onClick={() => window.print()}
      className="print:hidden px-4 py-2 rounded-lg text-sm font-bold text-white bg-slate-900 hover:bg-slate-800">
      {label}
    </button>
  )
}
