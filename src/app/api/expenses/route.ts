import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { type Notice } from '@/src/utils/notifyEmail'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { EXPENSE_CATEGORIES, descriptionRequired, expenseCategoryLabel, receiptRequired, usd } from '@/src/config/expenses'

/**
 * Expense reimbursements. All writes go through here (users can only read their own expense rows).
 *
 *   add      contractor saves an expense as a draft (only they can see it; nobody is notified)
 *   submit   contractor sends all of a hire's drafts for approval at once: ONE notice to the organizer
 *            (in-app only, no email, if earlier expenses are still waiting for review)
 *   withdraw contractor removes a draft, or a claim the organizer hasn't decided yet
 *   decide   organizer approves (in full or part) or rejects a submitted claim, any time before payout
 *
 * Drafts count against the allowance but don't block payout; unsent drafts are deleted at payout.
 * Money only moves at payout (/api/stripe/payout), which pays approved claims from the allowance
 * held at funding and refunds the rest.
 */

const RECEIPTS_BUCKET = 'receipts'
const MAX_DESCRIPTION = 500
const MAX_NOTE = 500

class ExpenseError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

type Admin = ReturnType<typeof createAdminClient>

export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new ExpenseError('Unauthorized', 401)

    const body = await req.json().catch(() => ({}))
    const admin = createAdminClient()

    switch (body?.action) {
      case 'add': return NextResponse.json(await addDraft(admin, user.id, body))
      case 'submit': return NextResponse.json(await submitDrafts(admin, user.id, body))
      case 'withdraw': return NextResponse.json(await withdraw(admin, user.id, body))
      case 'decide': return NextResponse.json(await decide(admin, user.id, body))
      default: throw new ExpenseError('Unknown action')
    }
  } catch (err: any) {
    if (err instanceof ExpenseError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[expenses] error:', err?.message)
    return NextResponse.json({ error: 'Something went wrong with this expense' }, { status: 500 })
  }
}

// Short-lived link to view a receipt, for the contractor or organizer on that expense only
export async function GET(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new ExpenseError('Unauthorized', 401)

    const id = new URL(req.url).searchParams.get('id') || ''
    const admin = createAdminClient()
    const { data: exp } = await admin
      .from('expenses').select('receipt_path, contractor_id, organizer_id').eq('id', id).maybeSingle()
    if (!exp || (exp.contractor_id !== user.id && exp.organizer_id !== user.id)) throw new ExpenseError('Not found', 404)
    if (!exp.receipt_path) throw new ExpenseError('No receipt attached', 404)

    const { data, error } = await admin.storage.from(RECEIPTS_BUCKET).createSignedUrl(exp.receipt_path, 300)
    if (error || !data?.signedUrl) throw new Error(error?.message || 'Could not sign receipt URL')
    return NextResponse.json({ url: data.signedUrl })
  } catch (err: any) {
    if (err instanceof ExpenseError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[expenses] receipt error:', err?.message)
    return NextResponse.json({ error: 'Could not open receipt' }, { status: 500 })
  }
}

// Load an application with its role and payment fields
async function loadApplication(admin: Admin, applicationId: string) {
  const { data } = await admin
    .from('applications')
    .select(`
      id, applicant_id, status, funding_status, payment_status, funded_expense_cents,
      jobs ( id, title, organizer_id, event_id, expense_allowance, expense_categories, events ( title ) )
    `)
    .eq('id', applicationId)
    .maybeSingle()
  if (!data) throw new ExpenseError('Job not found', 404)
  const app = data as any
  const job = Array.isArray(app.jobs) ? app.jobs[0] : app.jobs
  if (!job) throw new ExpenseError('Job not found', 404)
  const eventTitle = (Array.isArray(job.events) ? job.events[0] : job.events)?.title || 'your event'
  return { app, job, eventTitle }
}

// Expenses can change only while the application is hired, funded and not yet paid
function assertOpen(app: any) {
  if (app.payment_status === 'paid') throw new ExpenseError('This job has already been paid out, so expenses are closed.')
  if (app.status !== 'approved' || app.funding_status !== 'funded') {
    throw new ExpenseError('Expenses open once you’re hired and the organizer has paid for the job.')
  }
}

async function claimedCents(admin: Admin, applicationId: string, excludeId?: string) {
  const { data } = await admin.from('expenses').select('id, status, amount_cents, approved_cents').eq('application_id', applicationId)
  return (data || [])
    .filter(e => e.id !== excludeId && e.status !== 'rejected')
    .reduce((sum, e) => sum + (e.status === 'approved' ? (e.approved_cents ?? 0) : e.amount_cents), 0)
}

async function addDraft(admin: Admin, userId: string, body: any) {
  const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
  const category = typeof body.category === 'string' ? body.category : ''
  const amount = Number(body.amount) // ignored for mileage
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, MAX_DESCRIPTION) : ''
  const receiptPath = typeof body.receiptPath === 'string' && body.receiptPath ? body.receiptPath : null

  const { app, job } = await loadApplication(admin, applicationId)
  if (app.applicant_id !== userId) throw new ExpenseError('Job not found', 404)
  assertOpen(app)

  const allowanceCents: number = app.funded_expense_cents || 0
  if (allowanceCents <= 0) throw new ExpenseError('This role doesn’t include an expense allowance.')

  if (!EXPENSE_CATEGORIES.some(c => c.value === category)) throw new ExpenseError('Choose an expense type')
  const allowed: string[] = job.expense_categories || []
  if (allowed.length > 0 && !allowed.includes(category)) {
    throw new ExpenseError(`${expenseCategoryLabel(category)} isn’t covered for this role.`)
  }

  // Date of the expense: needed for the mileage rate, and useful to the organizer for every claim
  const expenseDate = typeof body.expenseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.expenseDate) ? body.expenseDate : ''
  if (!expenseDate) throw new ExpenseError('Enter the date of the expense')
  if (expenseDate > new Date().toISOString().slice(0, 10)) throw new ExpenseError('The expense date can’t be in the future')

  if (descriptionRequired(category) && !description) throw new ExpenseError('Describe what this expense was for')

  // Mileage: the server computes the amount from miles x the IRS rate in effect on that date
  let amountCents: number
  let miles: number | null = null
  let mileageRateCents: number | null = null
  if (category === 'mileage') {
    miles = Math.round(Number(body.miles) * 10) / 10
    if (!Number.isFinite(miles) || miles <= 0 || miles > 5000) throw new ExpenseError('Enter the miles driven')
    if (!description) throw new ExpenseError('Describe the trip, e.g. home to venue and back')
    const { data: rate } = await admin
      .from('mileage_rates')
      .select('cents_per_mile')
      .lte('effective_date', expenseDate)
      .order('effective_date', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (!rate) throw new ExpenseError('No mileage rate is set for that date. Please contact support.')
    mileageRateCents = Number(rate.cents_per_mile)
    amountCents = Math.round(miles * mileageRateCents)
  } else {
    amountCents = Math.round(amount * 100)
    if (!Number.isFinite(amount) || amountCents <= 0) throw new ExpenseError('Enter the amount spent')
  }

  if (receiptRequired(category) && !receiptPath) throw new ExpenseError('Attach a photo or PDF of the receipt.')
  // Receipts must be the contractor's own upload
  if (receiptPath && !receiptPath.startsWith(`${userId}/`)) throw new ExpenseError('Invalid receipt')

  const remaining = allowanceCents - await claimedCents(admin, app.id)
  if (amountCents > remaining) {
    throw new ExpenseError(remaining > 0
      ? `That’s more than the ${usd(remaining)} left in this role’s allowance.`
      : 'This role’s expense allowance is used up.')
  }

  const { data: inserted, error } = await admin.from('expenses').insert({
    application_id: app.id,
    job_id: job.id,
    contractor_id: userId,
    organizer_id: job.organizer_id,
    category,
    amount_cents: amountCents,
    description: description || null,
    receipt_path: receiptPath,
    expense_date: expenseDate,
    miles,
    mileage_rate_cents: mileageRateCents,
    status: 'draft',
  }).select('id').single()
  if (error) throw new Error(error.message)

  return { success: true, id: inserted.id }
}

// Send every draft on this hire for approval, with one notice to the organizer
async function submitDrafts(admin: Admin, userId: string, body: any) {
  const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
  const { app, job, eventTitle } = await loadApplication(admin, applicationId)
  if (app.applicant_id !== userId) throw new ExpenseError('Job not found', 404)
  assertOpen(app)

  const { data: rows, error: loadError } = await admin
    .from('expenses').select('id, status, category, amount_cents').eq('application_id', app.id)
  if (loadError) throw new Error(loadError.message)
  const drafts = (rows || []).filter(e => e.status === 'draft')
  if (drafts.length === 0) throw new ExpenseError('Add an expense first.')
  // Earlier expenses still waiting for review: the organizer already has an email about them
  const alreadyWaiting = (rows || []).some(e => e.status === 'submitted')

  const { data: sent, error } = await admin
    .from('expenses')
    .update({ status: 'submitted', submitted_at: new Date().toISOString() })
    .in('id', drafts.map(d => d.id))
    .eq('status', 'draft')
    .select('id, category, amount_cents')
  if (error) throw new Error(error.message)
  if (!sent || sent.length === 0) throw new ExpenseError('These expenses were already submitted.')

  const totalCents = sent.reduce((s, e) => s + e.amount_cents, 0)
  const count = sent.length === 1 ? '1 expense' : `${sent.length} expenses`
  const items = sent.map(e => `${expenseCategoryLabel(e.category)} ${usd(e.amount_cents)}`).join(', ')
  const { data: who } = await admin.from('profiles').select('full_name').eq('id', userId).maybeSingle()
  const name = who?.full_name || 'Your contractor'

  await deliverNotice(admin, {
    userId: job.organizer_id,
    title: 'Expenses to review 🧾',
    message: `${name} submitted ${count} (${usd(totalCents)}) for "${job.title}". Approve or reject each one before releasing pay.`,
    subject: `${name} submitted ${count} for ${job.title}`,
    details: [['Event', eventTitle], ['Role', job.title], ['Total', usd(totalCents)], ['Items', items]],
    link: job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard',
    cta: 'Review expenses',
    type: 'info',
  }, { email: !alreadyWaiting })

  return { success: true, submitted: sent.length, totalCents }
}

async function withdraw(admin: Admin, userId: string, body: any) {
  const expenseId = typeof body.expenseId === 'string' ? body.expenseId : ''
  const { data: exp } = await admin
    .from('expenses').select('id, contractor_id, status, receipt_path').eq('id', expenseId).maybeSingle()
  if (!exp || exp.contractor_id !== userId) throw new ExpenseError('Expense not found', 404)
  if (exp.status !== 'submitted' && exp.status !== 'draft') throw new ExpenseError('The organizer has already reviewed this expense.')

  const { error } = await admin.from('expenses').delete().eq('id', exp.id).in('status', ['draft', 'submitted'])
  if (error) throw new Error(error.message)
  if (exp.receipt_path) {
    const { error: rmError } = await admin.storage.from(RECEIPTS_BUCKET).remove([exp.receipt_path])
    if (rmError) console.error('[expenses] receipt cleanup failed:', rmError.message)
  }
  return { success: true }
}

async function decide(admin: Admin, userId: string, body: any) {
  const expenseId = typeof body.expenseId === 'string' ? body.expenseId : ''
  const decision = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : null
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, MAX_NOTE) : ''
  if (!decision) throw new ExpenseError('Choose approve or reject')

  const { data: exp } = await admin
    .from('expenses').select('id, application_id, organizer_id, contractor_id, amount_cents, category, status').eq('id', expenseId).maybeSingle()
  // Drafts haven't been sent to the organizer yet
  if (!exp || exp.organizer_id !== userId || exp.status === 'draft') throw new ExpenseError('Expense not found', 404)

  const { app, job, eventTitle } = await loadApplication(admin, exp.application_id)
  if (job.organizer_id !== userId) throw new ExpenseError('Expense not found', 404)
  assertOpen(app)

  let approvedCents: number | null = null
  if (decision === 'approved') {
    // Default: approve the full amount; the organizer may approve less
    approvedCents = body.approvedAmount == null || body.approvedAmount === ''
      ? exp.amount_cents
      : Math.round(Number(body.approvedAmount) * 100)
    if (!Number.isFinite(approvedCents) || approvedCents <= 0) throw new ExpenseError('Enter the amount to approve, or reject it')
    if (approvedCents > exp.amount_cents) throw new ExpenseError('You can’t approve more than the amount claimed.')
    const remaining = (app.funded_expense_cents || 0) - await claimedCents(admin, app.id, exp.id)
    if (approvedCents > remaining) throw new ExpenseError(`Only ${usd(Math.max(0, remaining))} of the allowance is left.`)
  }

  const { error } = await admin.from('expenses').update({
    status: decision,
    approved_cents: approvedCents,
    organizer_note: note || null,
    decided_at: new Date().toISOString(),
  }).eq('id', exp.id)
  if (error) throw new Error(error.message)

  if (!exp.contractor_id) return { success: true } // contractor account deleted: nobody to notify
  const what = `${usd(exp.amount_cents)} ${expenseCategoryLabel(exp.category).toLowerCase()} expense`
  await sendNotice(admin, {
    userId: exp.contractor_id,
    title: decision === 'approved' ? 'Expense approved ✅' : 'Expense not approved',
    message: decision === 'approved'
      ? `Your ${what} for "${job.title}" was approved${approvedCents !== exp.amount_cents ? ` for ${usd(approvedCents!)}` : ''}. It will be paid with your pay for this job.`
      : `Your ${what} for "${job.title}" wasn’t approved.${note ? ` Note from the organizer: "${note}"` : ''}`,
    details: [['Event', eventTitle], ['Role', job.title]],
    link: '/dashboard',
    cta: 'View expenses',
    type: decision === 'approved' ? 'success' : 'info',
  })

  return { success: true }
}

const sendNotice = (admin: Admin, n: Notice) => deliverNotice(admin, n)
