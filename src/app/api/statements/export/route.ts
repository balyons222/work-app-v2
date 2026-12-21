import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { buildStatements, isDate, receiptFileName, settledApplicationIds, type Statement, type StatementRole } from '@/src/utils/statements'

/**
 * CSV of settled bookings for bookkeeping. GET ?as=organizer|contractor&from=YYYY-MM-DD&to=YYYY-MM-DD
 * Organizer: one row per line item. "Cost" rows (pay, reimbursed expenses, FxD fees) add up to what the
 * organizer spent; "Payment" rows (card charges, refunds) are what hit their card. Both total the same.
 * Contractor: pay and reimbursements received.
 */
export async function GET(req: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const q = new URL(req.url).searchParams
  const as: StatementRole = q.get('as') === 'contractor' ? 'contractor' : 'organizer'
  const from = q.get('from'), to = q.get('to')
  if (!isDate(from) || !isDate(to) || from > to) return NextResponse.json({ error: 'Choose a valid date range' }, { status: 400 })

  try {
    const admin = createAdminClient()
    const ids = await settledApplicationIds(admin, user.id, as, from, to)
    const statements = await buildStatements(admin, ids)
    const csv = as === 'organizer' ? organizerCsv(statements) : contractorCsv(statements)
    return new NextResponse(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="fxd-${as}-statement-${from}-to-${to}.csv"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err: any) {
    console.error('[statements] export failed', err?.message)
    return NextResponse.json({ error: 'Could not build the export' }, { status: 500 })
  }
}

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '')
const money = (c: number | null) => (c == null ? '' : (c / 100).toFixed(2))
// Quote every text cell; neutralize spreadsheet formulas in user-entered text
const text = (v: string | null | undefined) => {
  let s = String(v ?? '')
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return `"${s.replace(/"/g, '""')}"`
}
const row = (cells: string[]) => cells.join(',')

function organizerCsv(list: Statement[]) {
  const out = [row(['Date', 'Event', 'Role', 'Contractor', 'Type', 'Category', 'Description', 'Hours', 'Miles', 'Cost', 'Payment', 'Booking ID', 'Stripe charge', 'Receipt file'].map(text))]
  for (const s of list) {
    if (s.status === 'in_progress') continue
    const common = (d: string | null) => [text(day(d)), text(s.eventTitle), text(s.jobTitle), text(s.contractorName)]
    const charge = s.payments.find(p => p.kind === 'charge')
    for (const p of s.payments.filter(p => p.kind !== 'refund')) {
      out.push(row([...common(p.date ?? (p === charge ? null : s.settledAt)), text(p.label), '""', '""', '', '', '', money(p.cents), text(s.id), text(p.stripeId), '""']))
    }
    for (const c of s.costs) {
      out.push(row([...common(c.date ?? s.settledAt), text(c.kind === 'pay' ? 'Contractor pay' : c.kind === 'fee' ? 'FxD fee' : 'Reimbursed expense'),
        text(c.category), text(c.kind === 'expense' ? c.description : c.label), c.hours == null ? '' : String(c.hours), c.miles == null ? '' : String(c.miles),
        money(c.cents), '', text(s.id), text(s.chargeId), text(receiptFileName(s, c))]))
    }
    for (const p of s.payments.filter(p => p.kind === 'refund')) {
      out.push(row([...common(p.date), text(p.label), '""', '""', '', '', '', money(p.cents), text(s.id), text(p.stripeId), '""']))
    }
  }
  return '﻿' + out.join('\r\n') + '\r\n'
}

function contractorCsv(list: Statement[]) {
  const out = [row(['Date', 'Event', 'Role', 'Organizer', 'Type', 'Category', 'Description', 'Hours', 'Miles', 'Amount', 'Booking ID', 'Stripe transfer', 'Receipt file'].map(text))]
  for (const s of list) {
    if (s.status === 'in_progress') continue
    for (const c of s.costs.filter(c => c.kind !== 'fee')) {
      out.push(row([text(day(c.kind === 'pay' ? s.settledAt : c.date ?? s.settledAt)), text(s.eventTitle), text(s.jobTitle), text(s.organizerName),
        text(c.kind === 'pay' ? 'Pay' : 'Reimbursement'), text(c.category), text(c.kind === 'expense' ? c.description : c.label),
        c.hours == null ? '' : String(c.hours), c.miles == null ? '' : String(c.miles), money(c.cents), text(s.id), text(s.transferId), text(receiptFileName(s, c))]))
    }
  }
  return '﻿' + out.join('\r\n') + '\r\n'
}
