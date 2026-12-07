import { NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { Resend } from 'resend'
import { alertAdmins } from '@/src/utils/alertAdmins'

const resend = new Resend(process.env.RESEND_API_KEY)
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any, // Keep aligned with fund-job + webhook
})

const supabaseAdmin = createAdminClient()

// Rows funded before funded_amount_cents/funded_labor_cents were recorded all used the old flat 10% fee
const LEGACY_FEE_RATE = 0.10

// Errors safe to show the organizer (anything else gets a generic message)
class PayoutError extends Error {
  constructor(message: string, public status = 400, public code?: string) { super(message) }
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new PayoutError('Unauthorized', 401)

    const body = await req.json()
    const applicationId = body?.applicationId
    if (!applicationId) throw new PayoutError('Application ID is required')
    // Flat-rate only: pay less than the full rate (e.g. the contractor left early). The rest is refunded.
    const adjustedCents = body?.amountCents == null ? null : Math.round(Number(body.amountCents))
    const adjustReason = typeof body?.adjustReason === 'string' ? body.adjustReason.trim().slice(0, 500) : ''

    // 1. Fetch application, escrow record, and job
    const { data, error } = await supabaseAdmin
      .from('applications')
      .select(`
        id, applicant_id, status, funding_status, payment_status, actual_hours,
        stripe_payment_intent_id, stripe_charge_id, funded_labor_cents, funded_amount_cents,
        funded_expense_cents, funded_expense_fee_cents,
        jobs ( id, title, rate, rate_type, estimated_hours, organizer_id, events ( title ) )
      `)
      .eq('id', applicationId)
      .single()

    if (error || !data) throw new PayoutError('Application not found', 404)
    const app = data as any
    const job = Array.isArray(app.jobs) ? app.jobs[0] : app.jobs
    const eventTitle = (Array.isArray(job?.events) ? job.events[0] : job?.events)?.title || 'your event'

    // 2. Ownership & state checks
    if (!job || job.organizer_id !== user.id) throw new PayoutError('Forbidden. You do not own this job.', 403)
    if (app.payment_status === 'paid') throw new PayoutError('This contractor has already been paid.')
    if (app.funding_status !== 'funded') throw new PayoutError('Cannot release: this job has not been paid for yet.')
    if (app.status !== 'approved') throw new PayoutError('Only approved (hired) applications can be paid out.')

    // 3. Resolve the escrow charge (older rows may predate stripe_charge_id being stored)
    let chargeId: string | null = app.stripe_charge_id
    if (!chargeId && app.stripe_payment_intent_id) {
      const pi = await stripe.paymentIntents.retrieve(app.stripe_payment_intent_id)
      chargeId = (pi.latest_charge as string) || null
    }
    if (!chargeId) throw new PayoutError('No payment found for this application. Please contact support.')

    // 4. What was actually funded. Never trust the live job rate/hours for the cap.
    let fundedLaborCents: number = app.funded_labor_cents
    if (!fundedLaborCents) {
      // Legacy rows funded before funded_labor_cents was recorded: derive from the charge (labor + 10% fee)
      const charge = await stripe.charges.retrieve(chargeId)
      fundedLaborCents = Math.round(charge.amount / (1 + LEGACY_FEE_RATE))
    }

    // 5. Payout amount
    let payoutCents = fundedLaborCents
    if (job.rate_type === 'hourly') {
      const actualHours = parseFloat(app.actual_hours)
      if (!Number.isFinite(actualHours) || actualHours <= 0) {
        throw new PayoutError('Log actual hours before releasing an hourly payout.')
      }
      payoutCents = Math.round(job.rate * actualHours * 100)
    } else if (adjustedCents !== null) {
      if (!Number.isFinite(adjustedCents) || adjustedCents <= 0) throw new PayoutError('Enter an amount greater than zero.')
      if (adjustedCents > fundedLaborCents) throw new PayoutError('The amount can’t be more than the pay held for this role.')
      if (adjustedCents < fundedLaborCents && adjustReason.length < 5) throw new PayoutError('Add a short reason for paying less than the full rate. The contractor will see it.')
      payoutCents = adjustedCents
    }
    if (payoutCents <= 0) throw new PayoutError('Payout amount must be greater than zero.')
    if (payoutCents > fundedLaborCents) {
      throw new PayoutError(
        'The logged hours exceed the payment held. Reduce the hours to the funded amount or fund the difference separately.',
        400, 'OVERTIME_EXCEEDS_ESCROW'
      )
    }

    // 5b. Expense reimbursements: every claim must be decided first; approved ones are paid with the labor
    const fundedExpenseCents: number = app.funded_expense_cents || 0
    const fundedExpenseFeeCents: number = app.funded_expense_fee_cents || 0
    const { data: expenses, error: expensesError } = await supabaseAdmin
      .from('expenses')
      .select('id, status, approved_cents')
      .eq('application_id', app.id)
    if (expensesError) throw new Error(expensesError.message)
    if ((expenses || []).some(e => e.status === 'submitted')) {
      throw new PayoutError('Approve or reject the contractor’s submitted expenses before releasing pay.', 400, 'EXPENSES_PENDING')
    }
    let expensePayoutCents = (expenses || [])
      .filter(e => e.status === 'approved')
      .reduce((sum, e) => sum + (e.approved_cents || 0), 0)
    if (expensePayoutCents > fundedExpenseCents) {
      throw new PayoutError('Approved expenses are more than the allowance held for this role. Reduce an approval and try again.')
    }

    // 6. Contractor account must be live
    const { data: contractor } = await supabaseAdmin
      .from('profiles')
      .select('id, stripe_account_id, email, full_name')
      .eq('id', app.applicant_id)
      .single()

    if (!contractor?.stripe_account_id) throw new PayoutError('Contractor has not connected a Stripe account.')
    const account = await stripe.accounts.retrieve(contractor.stripe_account_id)
    if (account.capabilities?.transfers !== 'active' || !account.payouts_enabled) {
      throw new PayoutError('Contractor’s Stripe account cannot receive transfers right now. Ask them to update their payout details.')
    }

    // 7. Transfer: reuse an existing one for this application (double-click / retry safe), else create
    //    with an idempotency key so concurrent requests produce exactly one transfer.
    const transferGroup = `application_${app.id}`
    const existing = await stripe.transfers.list({ transfer_group: transferGroup, limit: 1 })
    const transfer = existing.data[0] ?? await stripe.transfers.create({
      amount: payoutCents + expensePayoutCents,
      currency: 'usd',
      destination: contractor.stripe_account_id,
      source_transaction: chargeId, // Ties funds to the escrow charge, so it works before the balance settles
      transfer_group: transferGroup,
      description: `Payout for ${job.title}`,
      metadata: {
        application_id: app.id,
        job_id: job.id,
        labor_cents: String(payoutCents),
        reimbursement_cents: String(expensePayoutCents),
      },
    }, { idempotencyKey: `release-${app.id}` })

    // Use the amount that actually moved (matters if an earlier transfer was reused):
    // reimbursements first, the rest is labor
    expensePayoutCents = Math.min(expensePayoutCents, transfer.amount)
    payoutCents = transfer.amount - expensePayoutCents

    // 8. Mark paid. Conditional on not already paid, so concurrent requests don't double-process side effects.
    const { data: marked, error: updateError } = await supabaseAdmin
      .from('applications')
      .update({
        payment_status: 'paid',
        funding_status: 'released',
        payment_method: 'Stripe payout',
        stripe_transfer_id: transfer.id,
      })
      .eq('id', app.id)
      .neq('payment_status', 'paid')
      .select('id')

    if (updateError) {
      console.error('CRITICAL: Transfer sent but DB not updated', { applicationId: app.id, transferId: transfer.id }, updateError)
      return NextResponse.json({
        error: 'Payout was sent, but saving its status failed. Click Release again to finish. It will not pay twice.',
        transferId: transfer.id,
      }, { status: 500 })
    }

    // Another request already finished this payout; skip the refund, ledger and email
    if (!marked || marked.length === 0) {
      return NextResponse.json({ success: true, transferId: transfer.id })
    }

    // 9. Refund unused escrow to the organizer (hourly jobs that came in under estimate):
    //    the unused labor PLUS the platform fee charged on that unused labor.
    //    Fee charged at funding (rate from platformFees.ts at that time), fixed when funded.
    //    Plus any unused expense allowance and its share of the expense processing charge.
    const fundedFeeCents = app.funded_amount_cents && app.funded_labor_cents
      ? app.funded_amount_cents - app.funded_labor_cents - fundedExpenseCents - fundedExpenseFeeCents
      : Math.round(fundedLaborCents * LEGACY_FEE_RATE)
    const unusedLaborCents = fundedLaborCents - payoutCents
    const unusedFeeCents = unusedLaborCents > 0
      ? Math.round(fundedFeeCents * unusedLaborCents / fundedLaborCents)
      : 0
    const unusedExpenseCents = Math.max(0, fundedExpenseCents - expensePayoutCents)
    const unusedExpenseFeeCents = unusedExpenseCents > 0 && fundedExpenseCents > 0
      ? Math.round(fundedExpenseFeeCents * unusedExpenseCents / fundedExpenseCents)
      : 0
    const refundCents = unusedLaborCents + unusedFeeCents + unusedExpenseCents + unusedExpenseFeeCents

    if (refundCents > 0) {
      try {
        await stripe.refunds.create({
          charge: chargeId,
          amount: refundCents,
          metadata: {
            application_id: app.id,
            type: 'unused_escrow_refund',
            unused_labor_cents: String(unusedLaborCents),
            unused_fee_cents: String(unusedFeeCents),
            unused_expense_cents: String(unusedExpenseCents),
            unused_expense_fee_cents: String(unusedExpenseFeeCents),
          },
        }, { idempotencyKey: `refund-unused-${app.id}` })
      } catch (refundErr: any) {
        // Don't fail the contractor's payout, but this needs manual follow-up
        console.error('CRITICAL: Unused escrow refund failed — refund manually', { applicationId: app.id, chargeId, refundCents }, refundErr.message)
        await alertAdmins('Refund failed: refund manually in Stripe', `The contractor for "${job.title}" at ${eventTitle} was paid, but the organizer's refund of unused funds failed. Refund it by hand in the Stripe dashboard.`, [
          ['Application', app.id], ['Charge', chargeId], ['Amount to refund', `$${(refundCents / 100).toFixed(2)}`], ['Stripe error', refundErr?.message || 'unknown'],
        ])
      }
    }

    // 10. Ledger: the fee the platform keeps is the fee on labor actually paid out, plus the expense
    //     processing charge on reimbursements actually paid. Reimbursements are recorded separately
    //     from labor (net_amount is everything the contractor received).
    const platformFeeCents = (fundedFeeCents - unusedFeeCents) + (fundedExpenseFeeCents - unusedExpenseFeeCents)
    const transferCents = payoutCents + expensePayoutCents
    const { error: ledgerError } = await supabaseAdmin.from('payouts').insert({
      application_id: app.id,
      job_id: job.id,
      contractor_id: contractor.id,
      organizer_id: user.id,
      stripe_payment_intent_id: app.stripe_payment_intent_id,
      stripe_transfer_id: transfer.id,
      gross_amount: (transferCents + platformFeeCents) / 100, // Paid out + fees retained
      platform_fee: platformFeeCents / 100,
      net_amount: transferCents / 100,                       // Received by contractor (labor + reimbursements)
      reimbursement_amount: expensePayoutCents / 100,
      status: 'completed',
    })
    if (ledgerError) console.error('Payout ledger insert failed', { applicationId: app.id, transferId: transfer.id }, ledgerError.message)

    // 10b. Drafts the contractor never sent for approval are closed with the payout: delete them and their receipts
    const { data: droppedDrafts, error: draftError } = await supabaseAdmin
      .from('expenses').delete().eq('application_id', app.id).eq('status', 'draft').select('receipt_path')
    if (draftError) console.error('Draft expense cleanup failed', { applicationId: app.id }, draftError.message)
    const draftReceipts = (droppedDrafts || []).map(d => d.receipt_path).filter((p): p is string => !!p)
    if (draftReceipts.length > 0) {
      const { error: rmError } = await supabaseAdmin.storage.from('receipts').remove(draftReceipts)
      if (rmError) console.error('Draft receipt cleanup failed', { applicationId: app.id }, rmError.message)
    }

    // 11. "You got paid" email (failure never affects the payout response)
    if (contractor.email) {
      try {
        const firstName = escapeHtml(contractor.full_name?.split(' ')[0] || 'there')
        await resend.emails.send({
          from: 'FxD Events <hello@fxdevents.com>',
          to: contractor.email,
          subject: `You just got paid for ${job.title}! 💸`,
          html: `
            <div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 600px;">
              <h2 style="color: #4f46e5;">Payment Released! 🎉</h2>
              <p>Hi ${firstName},</p>
              <p>Great news! The organizer has released the payment for your work at <strong>${escapeHtml(eventTitle)}</strong>.</p>
              <div style="background-color: #f8fafc; padding: 16px; border-radius: 8px; margin: 20px 0; border: 1px solid #e2e8f0;">
                <p style="margin: 0; font-size: 14px; color: #64748b; text-transform: uppercase; font-weight: bold;">Amount Transferred</p>
                <p style="margin: 4px 0 0 0; font-size: 24px; font-weight: 900; color: #0f172a;">$${(transferCents / 100).toFixed(2)}</p>
                ${expensePayoutCents > 0 ? `<p style="margin: 8px 0 0 0; font-size: 14px; color: #64748b;">Pay $${(payoutCents / 100).toFixed(2)} + expense reimbursements $${(expensePayoutCents / 100).toFixed(2)}</p>` : ''}
                ${job.rate_type !== 'hourly' && payoutCents < fundedLaborCents ? `<p style="margin: 8px 0 0 0; font-size: 14px; color: #64748b;">The organizer paid $${(payoutCents / 100).toFixed(2)} of the $${(fundedLaborCents / 100).toFixed(2)} rate${adjustReason ? `: “${escapeHtml(adjustReason)}”` : ''}. Questions? Reply to this email.</p>` : ''}
              </div>
              <p>The funds are on their way to your connected bank account via Stripe. Transfers typically take 1-2 business days to appear depending on your bank.</p>
              <p>Keep up the great work!</p>
              <p><strong>The FxD Events Team</strong></p>
            </div>
          `,
        })
      } catch (emailErr) {
        console.error('Payout email failed (payout succeeded):', emailErr)
      }
    }

    return NextResponse.json({ success: true, transferId: transfer.id })
  } catch (err: any) {
    if (err instanceof PayoutError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    }
    console.error('Payout Release Error:', err)
    // Don't leak raw Stripe/DB errors to the client
    return NextResponse.json({ error: 'An unexpected error occurred while processing the payout.' }, { status: 500 })
  }
}
