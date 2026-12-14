// Server only: release a contractor's pay. Used by the organizer (Release Pay), the daily job
// (auto-release when the organizer doesn't respond to submitted hours) and FxD admins.
//
// Money flow, all on the platform account (separate charges and transfers):
//   - Labor up to what was paid at hiring, plus approved expenses, is transferred from the hiring charge.
//   - Approved hours beyond that are "overtime": charged to the organizer's saved card (up to the cap
//     they authorized at checkout) or paid by them through Checkout, then transferred from that charge.
//   - Anything held but not paid out (unused hours, unused expense allowance) is refunded with its fee.
import Stripe from 'stripe'
import { Resend } from 'resend'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { alertAdmins } from '@/src/utils/alertAdmins'
import { deliverNotice } from '@/src/utils/deliverNotice'
import { MAX_SUBMITTED_HOURS, usd } from '@/src/config/hours'
import { logAudit, type AuditActor, type AuditContext } from '@/src/utils/audit'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any, // Keep aligned with fund-job + webhook
})
const resend = new Resend(process.env.RESEND_API_KEY)
type Admin = ReturnType<typeof createAdminClient>

// Rows funded before funded_amount_cents/funded_labor_cents were recorded all used the old flat 10% fee
const LEGACY_FEE_RATE = 0.10

// Errors safe to show the user (anything else gets a generic message)
export class PayoutError extends Error {
  constructor(message: string, public status = 400, public code?: string, public extra?: Record<string, any>) { super(message) }
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

export type ReleaseActor =
  | { kind: 'organizer'; userId: string }
  | { kind: 'auto' }
  | { kind: 'admin' }

export type ReleaseOptions = {
  applicationId: string
  actor: ReleaseActor
  hours?: number | null         // hourly: approved hours (saved as actual_hours); defaults to actual_hours
  amountCents?: number | null   // flat-rate: pay less than the full rate
  adjustReason?: string         // shown to the contractor when paying less than submitted/full
  audit?: { ctx?: AuditContext; adminId?: string | null } // who made the request, for the evidence log
}

const APP_SELECT = `
  id, applicant_id, status, funding_status, payment_status, actual_hours,
  stripe_payment_intent_id, stripe_charge_id, funded_labor_cents, funded_amount_cents,
  funded_expense_cents, funded_expense_fee_cents,
  submitted_hours, hours_submitted_at, auto_release_at, hours_flagged_at,
  funding_customer_id, funding_payment_method_id, overtime_cap_cents,
  overtime_payment_intent_id, overtime_charge_id, overtime_labor_cents, overtime_fee_cents,
  jobs ( id, title, rate, rate_type, estimated_hours, organizer_id, event_id, events ( title ) )
`

export async function releasePayout(admin: Admin, opts: ReleaseOptions) {
  const { data, error } = await admin.from('applications').select(APP_SELECT).eq('id', opts.applicationId).single()
  if (error || !data) throw new PayoutError('Application not found', 404)
  const app = data as any
  const job = Array.isArray(app.jobs) ? app.jobs[0] : app.jobs
  const auditActor: AuditActor = opts.actor.kind === 'organizer' ? { type: 'user', id: opts.actor.userId }
    : opts.actor.kind === 'admin' ? { type: 'admin', id: opts.audit?.adminId ?? null } : { type: 'system' }
  const eventTitle = (Array.isArray(job?.events) ? job.events[0] : job?.events)?.title || 'your event'
  const isHourly = job?.rate_type === 'hourly'

  // 1. Who may release, and state checks
  if (!job) throw new PayoutError('Role not found', 404)
  if (opts.actor.kind === 'organizer' && job.organizer_id !== opts.actor.userId) throw new PayoutError('Forbidden. You do not own this job.', 403)
  if (app.payment_status === 'paid') throw new PayoutError('This contractor has already been paid.')
  if (app.funding_status !== 'funded') throw new PayoutError('Cannot release: this job has not been paid for yet.')
  if (app.status !== 'approved') throw new PayoutError('Only approved (hired) applications can be paid out.')
  if (opts.actor.kind === 'auto') {
    if (!app.hours_submitted_at || !app.auto_release_at) throw new PayoutError('Nothing was submitted for auto-release.')
    if (app.hours_flagged_at) throw new PayoutError('The organizer reported a problem; FxD decides this one.')
    if (new Date(app.auto_release_at) > new Date()) throw new PayoutError('The organizer’s review window is still open.')
  }

  // 2. The hiring charge
  let chargeId: string | null = app.stripe_charge_id
  if (!chargeId && app.stripe_payment_intent_id) {
    const pi = await stripe.paymentIntents.retrieve(app.stripe_payment_intent_id)
    chargeId = (pi.latest_charge as string) || null
  }
  if (!chargeId) throw new PayoutError('No payment found for this application. Please contact support.')

  // 3. What was actually funded. Never trust the live job rate/hours for the cap.
  let fundedLaborCents: number = app.funded_labor_cents
  if (!fundedLaborCents) {
    const charge = await stripe.charges.retrieve(chargeId)
    fundedLaborCents = Math.round(charge.amount / (1 + LEGACY_FEE_RATE))
  }
  const fundedExpenseCents: number = app.funded_expense_cents || 0
  const fundedExpenseFeeCents: number = app.funded_expense_fee_cents || 0
  const fundedFeeCents = app.funded_amount_cents && app.funded_labor_cents
    ? app.funded_amount_cents - app.funded_labor_cents - fundedExpenseCents - fundedExpenseFeeCents
    : Math.round(fundedLaborCents * LEGACY_FEE_RATE)
  const feeRate = fundedLaborCents > 0 ? fundedFeeCents / fundedLaborCents : 0

  // 4. Labor owed
  let approvedHours: number | null = null
  let laborDueCents = fundedLaborCents
  let adjustReason = (opts.adjustReason || '').trim().slice(0, 500)
  if (isHourly) {
    const raw = opts.hours ?? (opts.actor.kind === 'auto' ? app.submitted_hours : app.actual_hours)
    approvedHours = raw == null ? NaN : Number(raw)
    if (!Number.isFinite(approvedHours) || approvedHours <= 0) throw new PayoutError('Log actual hours before releasing an hourly payout.')
    if (approvedHours > MAX_SUBMITTED_HOURS) throw new PayoutError(`Hours can’t be more than ${MAX_SUBMITTED_HOURS}.`)
    approvedHours = Math.round(approvedHours * 100) / 100
    if (app.submitted_hours != null && approvedHours < Number(app.submitted_hours) && opts.actor.kind === 'organizer' && adjustReason.length < 5) {
      throw new PayoutError('You’re approving fewer hours than the contractor submitted. Add a short reason; they’ll see it.', 400, 'REASON_REQUIRED')
    }
    laborDueCents = Math.round(job.rate * approvedHours * 100)
    if (Number(app.actual_hours) !== approvedHours) {
      const { error: hoursError } = await admin.from('applications').update({ actual_hours: approvedHours }).eq('id', app.id)
      if (hoursError) throw new Error(hoursError.message)
    }
  } else if (opts.amountCents != null) {
    if (opts.actor.kind === 'auto') throw new PayoutError('Auto-release always pays the full rate.')
    const adjusted = Math.round(Number(opts.amountCents))
    if (!Number.isFinite(adjusted) || adjusted <= 0) throw new PayoutError('Enter an amount greater than zero.')
    if (adjusted > fundedLaborCents) throw new PayoutError('The amount can’t be more than the pay held for this role.')
    if (adjusted < fundedLaborCents && adjustReason.length < 5) throw new PayoutError('Add a short reason for paying less than the full rate. The contractor will see it.')
    laborDueCents = adjusted
  }
  if (laborDueCents <= 0) throw new PayoutError('Payout amount must be greater than zero.')
  const mainLaborCents = Math.min(laborDueCents, fundedLaborCents)
  const extraLaborCents = Math.max(0, laborDueCents - fundedLaborCents)

  // 5. Expenses: every claim decided first; approved ones are paid with the labor
  const { data: expenses, error: expensesError } = await admin.from('expenses').select('id, status, approved_cents').eq('application_id', app.id)
  if (expensesError) throw new Error(expensesError.message)
  if ((expenses || []).some(e => e.status === 'submitted')) {
    throw new PayoutError('Approve or reject the contractor’s submitted expenses before releasing pay.', 400, 'EXPENSES_PENDING')
  }
  let expensePayoutCents = (expenses || []).filter(e => e.status === 'approved').reduce((sum, e) => sum + (e.approved_cents || 0), 0)
  if (expensePayoutCents > fundedExpenseCents) {
    throw new PayoutError('Approved expenses are more than the allowance held for this role. Reduce an approval and try again.')
  }

  // 6. Contractor account must be live (checked before any overtime charge)
  const { data: contractor } = await admin.from('profiles').select('id, stripe_account_id, email, full_name').eq('id', app.applicant_id).single()
  if (!contractor?.stripe_account_id) throw new PayoutError('Contractor has not connected a Stripe account.')
  const account = await stripe.accounts.retrieve(contractor.stripe_account_id)
  if (account.capabilities?.transfers !== 'active' || !account.payouts_enabled) {
    throw new PayoutError('Contractor’s Stripe account cannot receive transfers right now. Ask them to update their payout details.')
  }

  // 7. Overtime: make sure it's paid for
  let otChargeId: string | null = app.overtime_charge_id
  let otLaborCents: number = app.overtime_labor_cents || 0
  let otFeeCents: number = app.overtime_fee_cents || 0
  if (extraLaborCents > 0) {
    if (otChargeId && otLaborCents < extraLaborCents) {
      throw new PayoutError(`Extra hours of ${usd(otLaborCents)} were already paid, but these hours need ${usd(extraLaborCents)}. Contact support to pay the rest.`, 400, 'OVERTIME_SHORT')
    }
    if (!otChargeId) {
      const feeCents = Math.round(extraLaborCents * feeRate)
      const needed = { extraLaborCents, feeCents, totalCents: extraLaborCents + feeCents }
      const canAutoCharge = app.funding_customer_id && app.funding_payment_method_id && extraLaborCents <= (app.overtime_cap_cents || 0)
      if (!canAutoCharge) {
        throw new PayoutError(
          `These hours are ${usd(extraLaborCents)} more than you paid at hiring. Pay ${usd(needed.totalCents)} for the extra hours (including the platform fee) to release pay.`,
          402, 'OVERTIME_PAYMENT_NEEDED', needed)
      }
      try {
        const pi = await stripe.paymentIntents.create({
          amount: needed.totalCents,
          currency: 'usd',
          customer: app.funding_customer_id,
          payment_method: app.funding_payment_method_id,
          off_session: true,
          confirm: true,
          description: `Extra hours: ${job.title}`,
          metadata: { application_id: app.id, job_id: job.id, type: 'overtime', labor_cents: String(extraLaborCents), fee_cents: String(feeCents) },
        }, { idempotencyKey: `overtime-${app.id}-${extraLaborCents}` })
        if (pi.status !== 'succeeded') throw new Error(`status ${pi.status}`)
        otChargeId = pi.latest_charge as string
        otLaborCents = extraLaborCents
        otFeeCents = feeCents
        const { error: otError } = await admin.from('applications').update({
          overtime_payment_intent_id: pi.id, overtime_charge_id: otChargeId,
          overtime_labor_cents: otLaborCents, overtime_fee_cents: otFeeCents,
        }).eq('id', app.id)
        if (otError) console.error('CRITICAL: overtime charged but not saved', { applicationId: app.id, paymentIntent: pi.id }, otError.message)
        await logAudit(admin, {
          event: 'overtime_charged', actor: auditActor, applicationId: app.id, jobId: job.id, stripeId: pi.id, ctx: opts.audit?.ctx,
          details: { charge: otChargeId, approved_hours: approvedHours, extra_labor_cents: extraLaborCents, fee_cents: feeCents, total_cents: needed.totalCents, cap_cents: app.overtime_cap_cents, off_session: true },
        })
      } catch (err: any) {
        console.error('[release] overtime auto-charge failed', { applicationId: app.id }, err?.message)
        await logAudit(admin, {
          event: 'overtime_charge_failed', actor: auditActor, applicationId: app.id, jobId: job.id, ctx: opts.audit?.ctx,
          details: { approved_hours: approvedHours, total_cents: needed.totalCents, error: String(err?.message || '').slice(0, 300) },
        })
        throw new PayoutError(
          `We couldn’t charge your saved card for the extra hours (${usd(needed.totalCents)}). Pay for them to release pay.`,
          402, 'OVERTIME_PAYMENT_NEEDED', needed)
      }
    }
  }

  // 8. Transfers: reuse any already made for this application (double-click / retry safe)
  // If Stripe refuses (most often: not enough available balance because automatic payouts already
  // swept the booking money to the bank), log it, alert FxD once a day, and tell the caller plainly.
  const transferGroup = `application_${app.id}`
  let mainTransfer: Stripe.Transfer
  let otTransfer: Stripe.Transfer | null = null
  // Stripe replays a failed request's result for 24h under the same idempotency key, so each logged
  // failure moves to a new key; double-clicks still share one (and the transfer list check above).
  const { count: failedAttempts } = await admin.from('audit_events').select('id', { count: 'exact', head: true })
    .eq('application_id', app.id).eq('event', 'payout_failed')
  const attempt = failedAttempts ? `-${failedAttempts}` : ''
  try {
    const existing = await stripe.transfers.list({ transfer_group: transferGroup, limit: 10 })
    const prevMain = existing.data.find(t => t.metadata?.part !== 'overtime' && t.metadata?.type !== 'cancellation')
    const prevOt = existing.data.find(t => t.metadata?.part === 'overtime')
    mainTransfer = prevMain ?? await stripe.transfers.create({
      amount: mainLaborCents + expensePayoutCents,
      currency: 'usd',
      destination: contractor.stripe_account_id,
      source_transaction: chargeId, // Ties funds to the hiring charge, so it works before the balance settles
      transfer_group: transferGroup,
      description: `Payout for ${job.title}`,
      metadata: { application_id: app.id, job_id: job.id, labor_cents: String(mainLaborCents), reimbursement_cents: String(expensePayoutCents) },
    }, { idempotencyKey: `release-${app.id}${attempt}` })
    otTransfer = prevOt ?? null
    if (!otTransfer && extraLaborCents > 0 && otChargeId) {
      otTransfer = await stripe.transfers.create({
        amount: extraLaborCents,
        currency: 'usd',
        destination: contractor.stripe_account_id,
        source_transaction: otChargeId,
        transfer_group: transferGroup,
        description: `Extra hours for ${job.title}`,
        metadata: { application_id: app.id, job_id: job.id, part: 'overtime', labor_cents: String(extraLaborCents) },
      }, { idempotencyKey: `release-ot-${app.id}${attempt}` })
    }
  } catch (err: any) {
    if (!String(err?.type || '').startsWith('Stripe')) throw err
    await reportPayoutFailure(admin, err, {
      appId: app.id, jobId: job.id, jobTitle: job.title, eventTitle, contractorName: contractor.full_name || 'Contractor',
      amountCents: mainLaborCents + expensePayoutCents + (otChargeId ? extraLaborCents : 0), chargeId, otChargeId,
      approvedHours, amountCentsRequested: isHourly ? null : (opts.amountCents ?? null), adjustReason,
      actorKind: opts.actor.kind, auditActor, ctx: opts.audit?.ctx,
    })
    throw new PayoutError(opts.actor.kind === 'organizer'
      ? 'Your approval is saved, but we couldn’t send the contractor’s pay just now. FxD has been notified and will send it. You don’t need to do anything else.'
      : `Stripe refused the transfer${err?.code ? ` (${err.code})` : ''}: ${String(err?.message || 'unknown error').slice(0, 300)}`,
      502, 'PAYOUT_FAILED')
  }

  // Use the amounts that actually moved (matters if an earlier transfer was reused): reimbursements first
  expensePayoutCents = Math.min(expensePayoutCents, mainTransfer.amount)
  const paidMainLaborCents = mainTransfer.amount - expensePayoutCents
  const paidOtLaborCents = otTransfer?.amount || 0
  const transferCents = mainTransfer.amount + paidOtLaborCents

  // 9. Mark paid. Conditional on not already paid, so concurrent requests don't double-process side effects.
  const { data: marked, error: updateError } = await admin
    .from('applications')
    .update({
      payment_status: 'paid',
      funding_status: 'released',
      payment_method: 'Stripe payout',
      stripe_transfer_id: mainTransfer.id,
      released_by: opts.actor.kind,
    })
    .eq('id', app.id)
    .or('payment_status.is.null,payment_status.neq.paid')
    .select('id')
  if (updateError) {
    console.error('CRITICAL: Transfer sent but DB not updated', { applicationId: app.id, transferId: mainTransfer.id }, updateError)
    throw new PayoutError('Payout was sent, but saving its status failed. Click Release again to finish. It will not pay twice.', 500)
  }
  if (!marked || marked.length === 0) return { transferId: mainTransfer.id, alreadyDone: true }

  // 10. Refund what was held but not paid out
  const unusedLaborCents = Math.max(0, fundedLaborCents - paidMainLaborCents)
  const unusedFeeCents = unusedLaborCents > 0 ? Math.round(fundedFeeCents * unusedLaborCents / fundedLaborCents) : 0
  const unusedExpenseCents = Math.max(0, fundedExpenseCents - expensePayoutCents)
  const unusedExpenseFeeCents = unusedExpenseCents > 0 && fundedExpenseCents > 0
    ? Math.round(fundedExpenseFeeCents * unusedExpenseCents / fundedExpenseCents) : 0
  const refundCents = unusedLaborCents + unusedFeeCents + unusedExpenseCents + unusedExpenseFeeCents
  // Overtime charged for more hours than were finally approved
  const unusedOtLaborCents = otChargeId ? Math.max(0, otLaborCents - paidOtLaborCents) : 0
  const unusedOtFeeCents = unusedOtLaborCents > 0 && otLaborCents > 0 ? Math.round(otFeeCents * unusedOtLaborCents / otLaborCents) : 0

  const refund = async (charge: string, amount: number, key: string, meta: Record<string, string>) => {
    try {
      await stripe.refunds.create({ charge, amount, metadata: { application_id: app.id, ...meta } }, { idempotencyKey: key })
    } catch (refundErr: any) {
      // Don't fail the contractor's payout, but this needs manual follow-up
      console.error('CRITICAL: Unused funds refund failed — refund manually', { applicationId: app.id, charge, amount }, refundErr?.message)
      await alertAdmins('Refund failed: refund manually in Stripe', `The contractor for "${job.title}" at ${eventTitle} was paid, but the organizer's refund of unused funds failed. Refund it by hand in the Stripe dashboard.`, [
        ['Application', app.id], ['Charge', charge], ['Amount to refund', usd(amount)], ['Stripe error', refundErr?.message || 'unknown'],
      ])
    }
  }
  if (refundCents > 0) {
    await refund(chargeId, refundCents, `refund-unused-${app.id}`, {
      type: 'unused_funds_refund',
      unused_labor_cents: String(unusedLaborCents), unused_fee_cents: String(unusedFeeCents),
      unused_expense_cents: String(unusedExpenseCents), unused_expense_fee_cents: String(unusedExpenseFeeCents),
    })
  }
  if (otChargeId && unusedOtLaborCents + unusedOtFeeCents > 0) {
    await refund(otChargeId, unusedOtLaborCents + unusedOtFeeCents, `refund-unused-ot-${app.id}`, { type: 'unused_overtime_refund' })
  }

  // 11. Ledger: fees kept are those on labor and reimbursements actually paid
  const platformFeeCents = (fundedFeeCents - unusedFeeCents) + (fundedExpenseFeeCents - unusedExpenseFeeCents) + (otFeeCents - unusedOtFeeCents)
  const { error: ledgerError } = await admin.from('payouts').insert({
    application_id: app.id,
    job_id: job.id,
    contractor_id: contractor.id,
    organizer_id: job.organizer_id,
    stripe_payment_intent_id: app.stripe_payment_intent_id,
    stripe_transfer_id: mainTransfer.id,
    gross_amount: (transferCents + platformFeeCents) / 100,
    platform_fee: platformFeeCents / 100,
    net_amount: transferCents / 100,
    reimbursement_amount: expensePayoutCents / 100,
    status: 'completed',
  })
  if (ledgerError) console.error('Payout ledger insert failed', { applicationId: app.id, transferId: mainTransfer.id }, ledgerError.message)

  // 12. Drafts the contractor never sent for approval are closed with the payout
  const { data: droppedDrafts, error: draftError } = await admin
    .from('expenses').delete().eq('application_id', app.id).eq('status', 'draft').select('receipt_path')
  if (draftError) console.error('Draft expense cleanup failed', { applicationId: app.id }, draftError.message)
  const draftReceipts = (droppedDrafts || []).map(d => d.receipt_path).filter((p): p is string => !!p)
  if (draftReceipts.length > 0) {
    const { error: rmError } = await admin.storage.from('receipts').remove(draftReceipts)
    if (rmError) console.error('Draft receipt cleanup failed', { applicationId: app.id }, rmError.message)
  }

  // 13. Tell people (failures never affect the payout)
  const laborPaidCents = paidMainLaborCents + paidOtLaborCents
  const notes: string[] = []
  if (isHourly && approvedHours != null) {
    notes.push(`${approvedHours} hours at $${job.rate}/hr${app.submitted_hours != null && Number(app.submitted_hours) !== approvedHours ? ` (you submitted ${Number(app.submitted_hours)})` : ''}`)
  }
  if (!isHourly && laborPaidCents < fundedLaborCents) notes.push(`The organizer paid ${usd(laborPaidCents)} of the ${usd(fundedLaborCents)} rate`)
  if (adjustReason && (notes.length > 0)) notes.push(`Organizer’s note: “${adjustReason}”`)
  if (opts.actor.kind === 'auto') notes.push('Released automatically because the organizer didn’t respond to your submission in time.')

  if (contractor.email) {
    try {
      const firstName = escapeHtml(contractor.full_name?.split(' ')[0] || 'there')
      await resend.emails.send({
        from: 'FxD Events <hello@fxdevents.com>',
        to: contractor.email,
        subject: `You just got paid for ${job.title}! 💸`,
        html: `
          <div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 600px;">
            <h2 style="color: #0B2A4A;">Payment Released! 🎉</h2>
            <p>Hi ${firstName},</p>
            <p>Your pay for <strong>${escapeHtml(eventTitle)}</strong> has been released.</p>
            <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; margin: 20px 0; border: 1px solid #e2e8f0;">
              <p style="margin: 0; font-size: 14px; color: #64748b; text-transform: uppercase; font-weight: bold;">Amount Transferred</p>
              <p style="margin: 4px 0 0 0; font-size: 24px; font-weight: 900; color: #0f172a;">${usd(transferCents)}</p>
              ${expensePayoutCents > 0 ? `<p style="margin: 8px 0 0 0; font-size: 14px; color: #64748b;">Pay ${usd(laborPaidCents)} + expense reimbursements ${usd(expensePayoutCents)}</p>` : ''}
              ${notes.map(n => `<p style="margin: 8px 0 0 0; font-size: 14px; color: #64748b;">${escapeHtml(n)}</p>`).join('')}
            </div>
            <p>The funds are on their way to your connected bank account via Stripe. Transfers typically take 1-2 business days to appear depending on your bank.</p>
            <p>Questions about the amount? Reply to this email.</p>
            <p><strong>The FxD Events Team</strong></p>
          </div>
        `,
      })
    } catch (emailErr) {
      console.error('Payout email failed (payout succeeded):', emailErr)
    }
  }
  if (opts.actor.kind !== 'organizer') {
    await deliverNotice(admin, {
      userId: job.organizer_id,
      title: 'Pay released',
      message: opts.actor.kind === 'auto'
        ? `Pay for "${job.title}" at ${eventTitle} was released automatically, because the contractor's submission wasn't approved or disputed within the review window.`
        : app.hours_flagged_at
          ? `FxD released pay for "${job.title}" at ${eventTitle} after reviewing the reported problem.`
          : `FxD released pay for "${job.title}" at ${eventTitle}.`,
      details: [
        ...(approvedHours != null ? [['Hours', String(approvedHours)] as [string, string]] : []),
        ['Paid to contractor', usd(transferCents)],
        ...(paidOtLaborCents > 0 ? [['Extra hours charged', usd(paidOtLaborCents + otFeeCents - unusedOtFeeCents)] as [string, string]] : []),
        ...(refundCents > 0 ? [['Refunded to you', usd(refundCents)] as [string, string]] : []),
      ],
      link: job.event_id ? `/dashboard/event/${job.event_id}` : '/dashboard', cta: 'View event', type: 'info',
    })
  }

  await logAudit(admin, {
    event: 'pay_released', actor: auditActor, applicationId: app.id, jobId: job.id, stripeId: mainTransfer.id, ctx: opts.audit?.ctx,
    details: {
      released_by: opts.actor.kind, rate_type: job.rate_type, rate: job.rate,
      submitted_hours: app.submitted_hours == null ? null : Number(app.submitted_hours), approved_hours: approvedHours,
      hours_submitted_at: app.hours_submitted_at, review_deadline: app.auto_release_at,
      adjust_reason: adjustReason || null, paid_to_contractor_cents: transferCents, overtime_labor_cents: paidOtLaborCents,
      refunded_to_organizer_cents: refundCents, transfer: mainTransfer.id, overtime_transfer: otTransfer?.id ?? null,
    },
  })

  return { transferId: mainTransfer.id, transferCents, refundCents }
}

type PayoutFailure = {
  appId: string; jobId: string; jobTitle: string; eventTitle: string; contractorName: string
  amountCents: number; chargeId: string; otChargeId: string | null
  approvedHours: number | null; amountCentsRequested: number | null; adjustReason: string
  actorKind: ReleaseActor['kind']; auditActor: AuditActor; ctx?: AuditContext
}

// Never throws. Every failure is logged; admins are emailed at most once a day per booking.
async function reportPayoutFailure(admin: Admin, err: any, f: PayoutFailure) {
  const code: string | null = err?.code ?? null
  const stripeMessage = String(err?.message || 'unknown error').slice(0, 300)
  console.error('[release] transfer failed', { applicationId: f.appId, code, requestId: err?.requestId }, stripeMessage)
  let alreadyAlerted = false
  try {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const { data } = await admin.from('audit_events').select('id')
      .eq('application_id', f.appId).eq('event', 'payout_failed').gte('occurred_at', since).limit(1)
    alreadyAlerted = (data || []).length > 0
  } catch { /* alert anyway */ }

  await logAudit(admin, {
    event: 'payout_failed', actor: f.auditActor, applicationId: f.appId, jobId: f.jobId, stripeId: f.chargeId, ctx: f.ctx,
    details: {
      attempted_by: f.actorKind, amount_cents: f.amountCents, charge: f.chargeId, overtime_charge: f.otChargeId,
      approved_hours: f.approvedHours, amount_cents_requested: f.amountCentsRequested, adjust_reason: f.adjustReason || null,
      stripe_code: code, stripe_message: stripeMessage, stripe_request: err?.requestId ?? null, admins_alerted: !alreadyAlerted,
    },
  })
  if (alreadyAlerted) return

  const who = f.actorKind === 'organizer' ? 'The organizer approved it' : f.actorKind === 'auto' ? 'Auto-release tried it' : 'An admin tried it'
  const what = code === 'balance_insufficient'
    ? `Stripe refused to send ${usd(f.amountCents)} because the platform balance doesn't have enough available funds, usually because automatic payouts already moved the booking money to the bank. Add funds in Stripe (Balances → Add to balance), wait until they show as available, then retry from Admin → Failed payouts.`
    : `Stripe refused the transfer of ${usd(f.amountCents)}: ${stripeMessage} Check the request in Stripe's logs, then retry from Admin → Failed payouts.`
  await alertAdmins('Payout failed: contractor not paid', `${who}, but ${f.contractorName} has not been paid for "${f.jobTitle}" at ${f.eventTitle}. ${what}`, [
    ['Booking', f.appId], ['Amount', usd(f.amountCents)], ['Charge', f.chargeId],
    ['Stripe error', code || 'unknown'], ['Stripe request', err?.requestId || '(none)'],
  ])
}
