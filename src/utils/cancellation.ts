// Server only: settle a cancelled role. Computes the split, pays the contractor what they're owed
// (approved expenses, late-cancel pay), refunds the organizer the rest, records it, and tells everyone.
import Stripe from 'stripe'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { alertAdmins } from '@/src/utils/alertAdmins'
import { LATE_CANCEL_PAY_RATE, cancelReasonLabel, graceEndsAt, isInGracePeriod, isLateCancel } from '@/src/config/cancellation'
import { logAudit } from '@/src/utils/audit'

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any, // Keep aligned with fund-job, payout and webhook
})

type Admin = ReturnType<typeof createAdminClient>

// Rows funded before funded_amount_cents/funded_labor_cents were recorded all used the old flat 10% fee
const LEGACY_FEE_RATE = 0.10

// Errors safe to show the user (anything else gets a generic message)
export class CancelError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

export const APP_SELECT = `
  id, applicant_id, status, funding_status, payment_status,
  stripe_payment_intent_id, stripe_charge_id, funded_labor_cents, funded_amount_cents,
  funded_expense_cents, funded_expense_fee_cents, hired_at,
  cancel_reason, cancel_note, cancel_requested_at, dispute_deadline, disputed_at, dispute_note,
  jobs ( id, title, rate_type, start_date, start_time, organizer_id, event_id, events ( title, event_date ) )
`

export async function loadApplication(admin: Admin, applicationId: string) {
  const { data, error } = await admin.from('applications').select(APP_SELECT).eq('id', applicationId).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new CancelError('Application not found', 404)
  const app = data as any
  const job = Array.isArray(app.jobs) ? app.jobs[0] : app.jobs
  if (!job) throw new CancelError('Role not found', 404)
  const event = Array.isArray(job.events) ? job.events[0] : job.events
  return { app, job, eventTitle: (event?.title as string) || 'your event' }
}

export type Settlement = 'no_show' | 'organizer'

export type Breakdown = {
  settlement: Settlement
  fundedCents: number          // everything the organizer paid
  laborCents: number
  feeCents: number             // platform fee on labor
  expenseCents: number         // expense allowance held
  expenseFeeCents: number      // expense processing charge
  approvedExpenseCents: number // paid to the contractor in every case
  latePayCents: number         // late-cancel pay to the contractor
  feeKeptCents: number         // kept by FxD
  contractorCents: number      // transferred to the contractor
  refundCents: number          // back to the organizer
  isLate: boolean
  // Set while a late cancel is waived because the contractor was hired recently (ISO time it ends)
  graceEndsAt: string | null
}

async function resolveCharge(app: any) {
  let chargeId: string | null = app.stripe_charge_id
  if (!chargeId && app.stripe_payment_intent_id) {
    const pi = await stripe.paymentIntents.retrieve(app.stripe_payment_intent_id)
    chargeId = (pi.latest_charge as string) || null
  }
  if (!chargeId) throw new CancelError('No payment was found for this role. Please contact support.')
  return chargeId
}

export async function computeBreakdown(admin: Admin, app: any, job: any, settlement: Settlement, now = new Date()): Promise<Breakdown> {
  let fundedCents: number = app.funded_amount_cents || 0
  let laborCents: number = app.funded_labor_cents || 0
  const expenseCents: number = app.funded_expense_cents || 0
  const expenseFeeCents: number = app.funded_expense_fee_cents || 0
  if (!fundedCents || !laborCents) {
    // Legacy rows: read the charge (labor + 10% fee, no expenses)
    const charge = await stripe.charges.retrieve(await resolveCharge(app))
    fundedCents = charge.amount
    laborCents = Math.round(charge.amount / (1 + LEGACY_FEE_RATE))
  }
  const feeCents = Math.max(0, fundedCents - laborCents - expenseCents - expenseFeeCents)

  const { data: expenses, error } = await admin.from('expenses').select('status, approved_cents').eq('application_id', app.id)
  if (error) throw new Error(error.message)
  if ((expenses || []).some(e => e.status === 'submitted')) {
    throw new CancelError('Approve or reject the contractor’s submitted expenses first.')
  }
  const approvedExpenseCents = Math.min(
    expenseCents,
    (expenses || []).filter(e => e.status === 'approved').reduce((s, e) => s + (e.approved_cents || 0), 0),
  )
  // Processing charge on the reimbursements actually paid stays with FxD, as at release
  const approvedExpenseFeeCents = expenseCents > 0 ? Math.round(expenseFeeCents * approvedExpenseCents / expenseCents) : 0

  const isLate = settlement === 'organizer' && isLateCancel(job, now, app.hired_at)
  const waived = settlement === 'organizer' && !isLate && isLateCancel(job, now) && isInGracePeriod(app.hired_at, now)
  const latePayCents = isLate ? Math.round(laborCents * LATE_CANCEL_PAY_RATE) : 0
  const feeKeptCents = settlement === 'no_show' ? approvedExpenseFeeCents : feeCents + expenseFeeCents
  const contractorCents = latePayCents + approvedExpenseCents
  const refundCents = Math.max(0, fundedCents - contractorCents - feeKeptCents)

  return {
    settlement, fundedCents, laborCents, feeCents, expenseCents, expenseFeeCents,
    approvedExpenseCents, latePayCents, feeKeptCents, contractorCents, refundCents, isLate,
    graceEndsAt: waived ? graceEndsAt(app.hired_at)!.toISOString() : null,
  }
}

const usd = (c: number) => `$${(c / 100).toFixed(2)}`

/**
 * Move the money and close the role. `from` lists the funding_status values this may settle from;
 * the row is claimed first (funding_status = 'settling') so two requests can't both settle it.
 */
export async function settleCancellation(admin: Admin, opts: {
  applicationId: string
  settlement: Settlement
  from: string[]
  // Written with the claim (e.g. the reason when an organizer cancels outright)
  extra?: Record<string, any>
}) {
  const { app, job, eventTitle } = await loadApplication(admin, opts.applicationId)
  if (app.payment_status === 'paid') throw new CancelError('This contractor has already been paid.')
  if (!opts.from.includes(app.funding_status)) throw new CancelError('This role’s payment can’t be cancelled right now.')

  const b = await computeBreakdown(admin, app, job, opts.settlement)
  const chargeId = await resolveCharge(app)

  // Contractor must be able to receive any pay owed (checked before claiming, so nothing is stuck)
  let contractorAccount: string | null = null
  if (b.contractorCents > 0) {
    const { data: contractor } = await admin.from('profiles').select('stripe_account_id').eq('id', app.applicant_id).maybeSingle()
    contractorAccount = contractor?.stripe_account_id || null
    const account = contractorAccount ? await stripe.accounts.retrieve(contractorAccount) : null
    if (!account || account.capabilities?.transfers !== 'active' || !account.payouts_enabled) {
      throw new CancelError('The contractor is owed part of this payment, but their Stripe account can’t receive it right now. Ask them to update their payout details, or contact support.')
    }
  }

  // Claim
  const { data: claimed, error: claimError } = await admin
    .from('applications')
    .update({ funding_status: 'settling', ...(opts.extra || {}) })
    .eq('id', app.id)
    .in('funding_status', opts.from)
    .or('payment_status.is.null,payment_status.neq.paid')
    .select('id')
  if (claimError) throw new Error(claimError.message)
  if (!claimed || claimed.length === 0) throw new CancelError('This role is already being cancelled. Refresh the page.', 409)

  // 1. Contractor's share (approved expenses + late-cancel pay)
  let transferId: string | null = null
  if (b.contractorCents > 0 && contractorAccount) {
    try {
      const transfer = await stripe.transfers.create({
        amount: b.contractorCents,
        currency: 'usd',
        destination: contractorAccount,
        source_transaction: chargeId,
        transfer_group: `application_${app.id}`,
        description: `Cancellation pay for ${job.title}`,
        metadata: {
          application_id: app.id, job_id: job.id, type: 'cancellation',
          late_cancel_cents: String(b.latePayCents), reimbursement_cents: String(b.approvedExpenseCents),
        },
      }, { idempotencyKey: `cancel-transfer-${app.id}` })
      transferId = transfer.id
    } catch (err: any) {
      // Nothing has moved yet: put the row back so it can be retried
      await admin.from('applications').update({ funding_status: app.funding_status }).eq('id', app.id).eq('funding_status', 'settling')
      console.error('[cancel] transfer failed', { applicationId: app.id }, err?.message)
      throw new CancelError('We couldn’t send the contractor’s share, so nothing was changed. Please try again.', 502)
    }
  }

  // 2. Organizer's refund
  let refundOk = true
  if (b.refundCents > 0) {
    try {
      await stripe.refunds.create({
        charge: chargeId,
        amount: b.refundCents,
        metadata: {
          application_id: app.id, type: 'cancellation_refund', settlement: b.settlement,
          late_cancel_cents: String(b.latePayCents), fee_kept_cents: String(b.feeKeptCents),
        },
      }, { idempotencyKey: `cancel-refund-${app.id}` })
    } catch (err: any) {
      refundOk = false
      console.error('CRITICAL: Cancellation refund failed — refund manually', { applicationId: app.id, chargeId, refundCents: b.refundCents }, err?.message)
      await alertAdmins('Refund failed: refund manually in Stripe', `A cancellation refund for "${job.title}" at ${eventTitle} failed. Refund it by hand in the Stripe dashboard.`, [
        ['Application', app.id], ['Charge', chargeId], ['Amount to refund', usd(b.refundCents)], ['Stripe error', err?.message || 'unknown'],
      ])
    }
  }

  // 3. Close the role. status/payment_status are left as they were (their allowed values aren't
  //    managed in this repo); funding_status 'refunded' is what marks the booking cancelled.
  const { error: closeError } = await admin.from('applications').update({
    funding_status: 'refunded',
    cancel_resolution: refundOk ? 'refunded' : 'refund_failed',
    cancel_resolved_at: new Date().toISOString(),
    refunded_cents: b.refundCents,
    late_cancel_cents: b.latePayCents,
    stripe_transfer_id: transferId,
  }).eq('id', app.id)
  if (closeError) {
    console.error('CRITICAL: cancellation settled in Stripe but not saved', { applicationId: app.id, transferId }, closeError.message)
    await alertAdmins('Cancellation not saved', `The money for a cancelled role moved in Stripe, but saving it failed. Set application ${app.id} to funding_status 'refunded' by hand (it's stuck on 'settling').`)
  }

  await logAudit(admin, {
    event: 'cancellation_settled', actor: { type: 'system' }, applicationId: app.id, jobId: job.id, stripeId: transferId,
    details: {
      settlement: opts.settlement, refund_ok: refundOk, refund_cents: b.refundCents, fee_kept_cents: b.feeKeptCents,
      late_pay_cents: b.latePayCents, approved_expense_cents: b.approvedExpenseCents, transfer: transferId,
    },
  })

  // 4. Ledger: what the contractor received and what FxD kept
  if (b.contractorCents > 0 || b.feeKeptCents > 0) {
    const { error: ledgerError } = await admin.from('payouts').insert({
      application_id: app.id, job_id: job.id, contractor_id: app.applicant_id, organizer_id: job.organizer_id,
      stripe_payment_intent_id: app.stripe_payment_intent_id, stripe_transfer_id: transferId,
      gross_amount: (b.contractorCents + b.feeKeptCents) / 100,
      platform_fee: b.feeKeptCents / 100,
      net_amount: b.contractorCents / 100,
      reimbursement_amount: b.approvedExpenseCents / 100,
      status: 'cancelled',
    })
    if (ledgerError) console.error('Cancellation ledger insert failed', { applicationId: app.id }, ledgerError.message)
  }

  // 5. Drafts the contractor never submitted are closed with the role
  const { data: drafts } = await admin.from('expenses').delete().eq('application_id', app.id).eq('status', 'draft').select('receipt_path')
  const receipts = (drafts || []).map(d => d.receipt_path).filter((p): p is string => !!p)
  if (receipts.length > 0) await admin.storage.from('receipts').remove(receipts)

  // 6. Tell both sides
  const reason = cancelReasonLabel(opts.extra?.cancel_reason ?? app.cancel_reason)
  const link = job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard'
  await deliverNotice(admin, {
    userId: job.organizer_id,
    title: refundOk ? 'Refund issued' : 'Refund delayed',
    message: refundOk
      ? `Your refund for "${job.title}" at ${eventTitle} is on its way. Card refunds usually take 5–10 business days to appear.`
      : `The role "${job.title}" at ${eventTitle} was cancelled, but the refund needs a manual step on our side. FxD has been alerted and will send it shortly.`,
    details: [
      ['Reason', reason],
      ['Refund', usd(b.refundCents)],
      ...(b.feeKeptCents > 0 ? [['Fees not refunded', usd(b.feeKeptCents)] as [string, string]] : []),
      ...(b.latePayCents > 0 ? [['Late-cancellation pay to contractor', usd(b.latePayCents)] as [string, string]] : []),
      ...(b.approvedExpenseCents > 0 ? [['Approved expenses paid to contractor', usd(b.approvedExpenseCents)] as [string, string]] : []),
    ],
    link, cta: 'View event', type: 'info',
  })
  await deliverNotice(admin, {
    userId: app.applicant_id,
    title: b.settlement === 'no_show' ? 'No-show refund sent to the organizer' : 'A booking was cancelled',
    message: b.settlement === 'no_show'
      ? `The organizer's payment for "${job.title}" at ${eventTitle} was refunded because you were reported as a no-show.`
      : `The organizer cancelled "${job.title}" at ${eventTitle}.${b.contractorCents > 0 ? ' You’re being paid for the late cancellation.' : ''}`,
    details: [
      ['Reason', reason],
      ...(b.latePayCents > 0 ? [['Late-cancellation pay', usd(b.latePayCents)] as [string, string]] : []),
      ...(b.approvedExpenseCents > 0 ? [['Approved expenses', usd(b.approvedExpenseCents)] as [string, string]] : []),
    ],
    link: '/dashboard', cta: 'Open dashboard', type: 'info',
  })

  return { breakdown: b, refundOk }
}

// Settle no-show reports whose dispute window has passed (daily job, organizer "Finish refund", admin)
export async function settleExpiredNoShows(admin: Admin, now = new Date()) {
  const { data } = await admin.from('applications').select('id')
    .eq('funding_status', 'no_show_reported').lte('dispute_deadline', now.toISOString()).limit(50)
  const results: { id: string; ok: boolean; error?: string }[] = []
  for (const row of data || []) {
    try {
      await settleCancellation(admin, { applicationId: row.id, settlement: 'no_show', from: ['no_show_reported'] })
      results.push({ id: row.id, ok: true })
    } catch (err: any) {
      console.error('[no-show] settle failed', row.id, err?.message)
      results.push({ id: row.id, ok: false, error: err?.message })
    }
  }
  return results
}
