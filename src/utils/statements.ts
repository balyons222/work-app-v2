// Server only: per-booking statements for organizers' and contractors' bookkeeping.
// The statement page, the CSV export and the receipts download all build from here, so they agree.
//
// Final numbers come from the payouts ledger written at release or cancellation:
//   contractor pay  = net_amount − reimbursement_amount
//   reimbursements  = reimbursement_amount (itemized from approved expenses)
//   FxD fees        = platform_fee
//   refund          = refunded_cents for a cancellation, otherwise charged − (pay + reimbursements + fees)
// so the costs always add up to what the organizer was charged minus what was refunded.
import Stripe from 'stripe'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { expenseCategoryLabel } from '@/src/config/expenses'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any, // Keep aligned with fund-job + webhook
})
type Admin = ReturnType<typeof createAdminClient>

export const RECEIPTS_BUCKET = 'receipts'
const MAX_STRIPE_LOOKUPS = 100 // older bookings that didn't record the charge amount or date

export type CostLine = {
  kind: 'pay' | 'expense' | 'fee'
  label: string
  category: string | null
  description: string | null
  date: string | null
  hours: number | null
  miles: number | null
  cents: number
  expenseId: string | null
  receiptPath: string | null
}
export type PaymentLine = { kind: 'charge' | 'overtime' | 'refund'; label: string; date: string | null; cents: number; stripeId: string | null }

export type Statement = {
  id: string
  status: 'final' | 'cancelled' | 'in_progress'
  jobTitle: string
  eventTitle: string
  eventDate: string | null
  organizerId: string | null
  organizerName: string
  contractorId: string
  contractorName: string
  rateType: string | null
  rate: number | null
  settledAt: string | null
  chargeId: string | null
  transferId: string | null
  costs: CostLine[]          // organizer's costs (estimates while in progress)
  payments: PaymentLine[]    // card charges (+) and refunds (−)
  totalCostCents: number
  totalPaidCents: number     // charges − refunds; equals totalCostCents once final
  contractorPayCents: number
  contractorReimbursedCents: number
  notes: string[]
}

const cents = (usd: number | null | undefined) => Math.round(Number(usd || 0) * 100)
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null)

const APP_SELECT = `
  id, applicant_id, status, funding_status, payment_status, actual_hours, hired_at, created_at,
  funded_amount_cents, funded_labor_cents, funded_expense_cents, stripe_charge_id,
  overtime_charge_id, overtime_labor_cents, overtime_fee_cents,
  refunded_cents, late_cancel_cents, cancel_resolution, stripe_transfer_id,
  jobs ( id, title, rate, rate_type, organizer_id, start_date, events ( title, event_date ) )
`

/** Build statements for the given bookings. Bookings that were never paid are skipped. */
export async function buildStatements(admin: Admin, applicationIds: string[]): Promise<Statement[]> {
  if (applicationIds.length === 0) return []
  const out: Statement[] = []
  for (let i = 0; i < applicationIds.length; i += 200) {
    const ids = applicationIds.slice(i, i + 200)
    const [{ data: apps }, { data: ledger }, { data: expenses }] = await Promise.all([
      admin.from('applications').select(APP_SELECT).in('id', ids),
      admin.from('payouts').select('application_id, created_at, net_amount, reimbursement_amount, platform_fee, stripe_transfer_id, status')
        .in('application_id', ids).order('created_at', { ascending: false }),
      admin.from('expenses').select('id, application_id, category, description, expense_date, approved_cents, miles, receipt_path, decided_at')
        .in('application_id', ids).eq('status', 'approved').order('expense_date', { ascending: true }),
    ])
    const appRows = (apps || []) as any[]
    const people = new Set<string>()
    for (const a of appRows) { people.add(a.applicant_id); const j = one(a.jobs) as any; if (j?.organizer_id) people.add(j.organizer_id) }
    const { data: profiles } = await admin.from('profiles').select('id, full_name, company_name').in('id', [...people])
    const nameOf = new Map((profiles || []).map(p => [p.id, p]))
    const ledgerOf = new Map<string, any>()
    for (const l of ledger || []) if (l.application_id && !ledgerOf.has(l.application_id)) ledgerOf.set(l.application_id, l)
    const expensesOf = new Map<string, any[]>()
    for (const e of expenses || []) expensesOf.set(e.application_id, [...(expensesOf.get(e.application_id) || []), e])

    let lookups = 0
    for (const a of appRows) {
      const charged = a.funded_amount_cents as number | null
      if (!a.stripe_charge_id && !charged) continue // never paid
      let chargeCents = charged
      let chargeDate: string | null = a.hired_at
      if ((!chargeCents || !chargeDate) && a.stripe_charge_id && lookups < MAX_STRIPE_LOOKUPS) {
        lookups++
        try {
          const ch = await stripe.charges.retrieve(a.stripe_charge_id)
          chargeCents = chargeCents || ch.amount
          chargeDate = chargeDate || new Date(ch.created * 1000).toISOString()
        } catch { /* leave unknown */ }
      }
      out.push(buildOne(a, ledgerOf.get(a.id), expensesOf.get(a.id) || [], nameOf, chargeCents, chargeDate))
    }
  }
  return out
}

function buildOne(a: any, l: any, exps: any[], nameOf: Map<string, any>, chargeCents: number | null, chargeDate: string | null): Statement {
  const job = one(a.jobs) as any
  const ev = one(job?.events) as any
  const org = nameOf.get(job?.organizer_id)
  const con = nameOf.get(a.applicant_id)
  const notes: string[] = []
  const otCents = a.overtime_charge_id ? (a.overtime_labor_cents || 0) + (a.overtime_fee_cents || 0) : 0
  const cancelled = a.funding_status === 'refunded'
  const base = {
    id: a.id, jobTitle: job?.title || 'Role', eventTitle: ev?.title || 'Event', eventDate: ev?.event_date || job?.start_date || null,
    organizerId: job?.organizer_id ?? null, organizerName: org?.company_name || org?.full_name || 'Organizer',
    contractorId: a.applicant_id, contractorName: con?.full_name || 'Contractor',
    rateType: job?.rate_type ?? null, rate: job?.rate ?? null, chargeId: a.stripe_charge_id ?? null,
  }
  const payments: PaymentLine[] = []
  if (chargeCents) payments.push({ kind: 'charge', label: 'Card charge at hiring', date: chargeDate, cents: chargeCents, stripeId: a.stripe_charge_id ?? null })
  else notes.push('The amount charged at hiring isn’t recorded for this older booking. See the card statement or Stripe receipt.')
  if (otCents) payments.push({ kind: 'overtime', label: 'Card charge for extra hours', date: null, cents: otCents, stripeId: a.overtime_charge_id })

  // Not settled yet: show what was paid at hiring and how it splits
  if (!l) {
    const labor = a.funded_labor_cents || 0
    const allowance = a.funded_expense_cents || 0
    const fees = chargeCents ? Math.max(0, chargeCents - labor - allowance) : 0
    const costs: CostLine[] = []
    if (labor) costs.push(line('pay', 'Contractor pay (estimate)', { cents: labor }))
    if (allowance) costs.push(line('expense', 'Expense allowance (unused amount is refunded)', { cents: allowance }))
    if (fees) costs.push(line('fee', 'FxD fees', { cents: fees }))
    notes.push(cancelled || a.payment_status === 'paid'
      ? 'This booking was settled, but its payout record is missing, so the final amounts can’t be shown. Contact FxD for a statement.'
      : 'Not final yet. The statement is completed when pay is released or the booking is cancelled; the final amounts and any refund appear then.')
    const total = payments.reduce((s, p) => s + p.cents, 0)
    return { ...base, status: 'in_progress', settledAt: null, transferId: null, costs, payments,
      totalCostCents: costs.reduce((s, c) => s + c.cents, 0), totalPaidCents: total, contractorPayCents: 0, contractorReimbursedCents: 0, notes }
  }

  const reimbCents = cents(l.reimbursement_amount)
  const payCents = cents(l.net_amount) - reimbCents
  const feeCents = cents(l.platform_fee)
  const settledAt: string = l.created_at
  const costs: CostLine[] = []
  if (payCents > 0) {
    const hourly = base.rateType === 'hourly' && a.actual_hours != null && !cancelled
    costs.push(line('pay', cancelled ? 'Late-cancellation pay to contractor' : hourly ? `Contractor pay: ${Number(a.actual_hours)} hours × $${base.rate}/hr` : 'Contractor pay', {
      cents: payCents, date: settledAt, hours: hourly ? Number(a.actual_hours) : null,
    }))
  }
  let itemized = 0
  for (const e of exps) {
    const c = e.approved_cents || 0
    itemized += c
    costs.push(line('expense', `Reimbursed expense: ${expenseCategoryLabel(e.category)}`, {
      category: expenseCategoryLabel(e.category), description: e.description, date: e.expense_date, miles: e.miles == null ? null : Number(e.miles),
      cents: c, expenseId: e.id, receiptPath: e.receipt_path,
    }))
  }
  if (itemized !== reimbCents) {
    notes.push(`Itemized expenses (${fmt(itemized)}) differ from the reimbursement paid (${fmt(reimbCents)}). Contact FxD.`)
  }
  if (feeCents > 0) costs.push(line('fee', 'FxD fees', { cents: feeCents, date: settledAt }))
  const totalCost = payCents + reimbCents + feeCents

  const chargedTotal = (chargeCents || 0) + otCents
  let refundCents = cancelled && a.refunded_cents != null ? a.refunded_cents : chargedTotal - totalCost
  if (!chargeCents) refundCents = 0
  if (refundCents < 0) { notes.push('Charges recorded are less than the costs. Contact FxD.'); refundCents = 0 }
  if (refundCents > 0) payments.push({ kind: 'refund', label: cancelled ? 'Cancellation refund' : 'Refund of unused hours and allowance', date: settledAt, cents: -refundCents, stripeId: a.stripe_charge_id ?? null })
  if (a.cancel_resolution === 'refund_failed') notes.push('The automatic refund failed and was handled by FxD separately.')
  const paid = payments.reduce((s, p) => s + p.cents, 0)
  if (chargeCents && paid !== totalCost) notes.push(`Payments (${fmt(paid)}) and costs (${fmt(totalCost)}) differ. Contact FxD.`)

  return { ...base, status: cancelled ? 'cancelled' : 'final', settledAt, transferId: l.stripe_transfer_id ?? a.stripe_transfer_id ?? null,
    costs, payments, totalCostCents: totalCost, totalPaidCents: paid, contractorPayCents: payCents, contractorReimbursedCents: reimbCents, notes }
}

function line(kind: CostLine['kind'], label: string, f: Partial<CostLine> & { cents: number }): CostLine {
  return { kind, label, category: null, description: null, date: null, hours: null, miles: null, expenseId: null, receiptPath: null, ...f }
}

export const fmt = (c: number) => `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export type StatementRole = 'organizer' | 'contractor'

/** Settled bookings (released or cancelled) for a user in a date range, newest first. Dates are YYYY-MM-DD, UTC. */
export async function settledApplicationIds(admin: Admin, userId: string, role: StatementRole, from: string, to: string): Promise<string[]> {
  const end = new Date(`${to}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 1)
  const { data } = await admin.from('payouts').select('application_id, created_at')
    .eq(role === 'organizer' ? 'organizer_id' : 'contractor_id', userId)
    .gte('created_at', `${from}T00:00:00Z`).lt('created_at', end.toISOString())
    .order('created_at', { ascending: false }).limit(2000)
  return [...new Set((data || []).map(r => r.application_id).filter((x): x is string => !!x))]
}

/** Who may see a statement: its organizer, its contractor, or an FxD admin. */
export function viewerRole(s: Statement, userId: string, isAdmin: boolean): StatementRole | 'admin' | null {
  if (s.organizerId === userId) return 'organizer'
  if (s.contractorId === userId) return 'contractor'
  return isAdmin ? 'admin' : null
}

// File name for a receipt, shared by the CSV and the receipts download so they match
export function receiptFileName(s: Statement, c: CostLine): string | null {
  if (!c.receiptPath || !c.expenseId) return null
  const ext = (c.receiptPath.match(/\.([A-Za-z0-9]{1,5})$/)?.[1] || 'bin').toLowerCase()
  const slug = (t: string) => t.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 30) || 'x'
  return `${c.date || 'undated'}_${slug(s.eventTitle)}_${slug(s.contractorName)}_${slug(c.category || 'expense')}_${(c.cents / 100).toFixed(2)}_${c.expenseId.slice(0, 8)}.${ext}`
}

export const isDate = (s: string | null | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s))
export function defaultRange() {
  const y = new Date().getUTCFullYear()
  return { from: `${y}-01-01`, to: `${y}-12-31` }
}
