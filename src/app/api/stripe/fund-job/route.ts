import { NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient as createServerClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { platformFeeRate } from '@/src/config/platformFees'
import { expenseFunding, expenseProcessingRate } from '@/src/config/expenses'
import { overtimeCapCents, checkoutConsentText } from '@/src/config/hours'
import { logAudit, requestContext, sha256 } from '@/src/utils/audit'

// Initialize Stripe
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any,
})

export async function POST(req: Request) {
  try {
    const supabase = await createServerClient()
    
    // 1. Authenticate the caller
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { applicationId } = await req.json()
    if (!applicationId) return NextResponse.json({ error: 'Application ID is required' }, { status: 400 })

    // 2. Fetch application and job data (User Context)
    const { data: application, error: appError } = await supabase
      .from('applications')
      .select(`
        id, funding_status, status, applicant_id,
        jobs!inner ( id, rate, rate_type, estimated_hours, organizer_id, title, event_id, expense_allowance )
      `)
      .eq('id', applicationId)
      .single()

    if (appError || !application) return NextResponse.json({ error: 'Application not found' }, { status: 404 })

    // Supabase types joined rows as arrays; at runtime a many-to-one join returns a single object
    const job: any = Array.isArray(application.jobs) ? application.jobs[0] : application.jobs
    if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 })

    // 3. Strict Status & Ownership Checks
    if (job.organizer_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden. You do not own this job.' }, { status: 403 })
    }
    if (['funded', 'released', 'no_show_reported', 'disputed', 'settling'].includes(application.funding_status ?? '')) {
      return NextResponse.json({ error: 'This application has already been funded.' }, { status: 400 })
    }
    if (application.funding_status === 'refunded') {
      return NextResponse.json({ error: 'This booking was cancelled and refunded, so it can’t be paid again.' }, { status: 400 })
    }
    if (application.status !== 'pending' && application.status !== 'approved') {
      return NextResponse.json({ error: 'Application must be pending or approved to fund.' }, { status: 400 })
    }

    // 4. Service-Role Fetch for Contractor Profile (Bypasses RLS)
    const supabaseAdmin = createAdminClient()
    
    const { data: contractor } = await supabaseAdmin
      .from('profiles')
      .select('id, stripe_account_id, full_name')
      .eq('id', application.applicant_id)
      .single()

    if (!contractor?.stripe_account_id) {
      return NextResponse.json({ error: 'Contractor has not connected a Stripe account.' }, { status: 400 })
    }

    // 5. Live Stripe Account Verification (Updated to include transfers capability)
    const stripeAccount = await stripe.accounts.retrieve(contractor.stripe_account_id)
    const canReceive = stripeAccount.capabilities?.transfers === 'active' && stripeAccount.payouts_enabled
    
    if (!canReceive) {
      return NextResponse.json({ 
        error: 'Cannot take payment: This contractor’s Stripe account cannot currently receive transfers and payouts.' 
      }, { status: 400 })
    }

    // 6. Safe Integer Math (Cents)
    const laborCost = job.rate_type === 'hourly' 
      ? (job.rate * (job.estimated_hours || 0)) 
      : job.rate

    const laborCents = Math.round(laborCost * 100)

    // Fee depends on the organizer's plan AT FUNDING TIME (rates in src/config/platformFees.ts).
    // The charged amount is stored by the webhook, so payout uses the rate actually paid.
    const { data: organizer } = await supabaseAdmin
      .from('profiles')
      .select('plan_tier, stripe_customer_id')
      .eq('id', user.id)
      .single()
    const feeRate = platformFeeRate(organizer?.plan_tier)
    const feeCents = Math.round(laborCents * feeRate)

    // Expense allowance: held with the labor, no platform fee (small processing charge on Basic).
    // Approved expenses are paid out with the labor; unused allowance is refunded at release.
    const { expenseCents, expenseFeeCents } = expenseFunding(job.expense_allowance, organizer?.plan_tier)
    const amountInCents = laborCents + feeCents + expenseCents + expenseFeeCents
    // Hourly roles: the organizer authorizes charging approved overtime (up to this much labor) to the saved card
    const otCapCents = overtimeCapCents(job.rate_type, laborCents)

    if (amountInCents < 50) {
      return NextResponse.json({ error: 'Total payment must be at least $0.50' }, { status: 400 })
    }

    // 7. Environment & Unified URL Configuration (Trailing slash fixed)
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL
    if (!siteUrl && process.env.NODE_ENV === 'production') {
      throw new Error('NEXT_PUBLIC_SITE_URL environment variable is missing in production.')
    }
    const baseUrl = siteUrl?.replace(/\/$/, '') || 'http://localhost:3000'
    
    const successUrl = `${baseUrl}/dashboard/event/${job.event_id}?funded=true`
    const cancelUrl = `${baseUrl}/dashboard/event/${job.event_id}?funded=cancelled`

    // 8. Create the Stripe Checkout Session (Expires in 30 mins, idempotency key removed)
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: `Contractor payment: ${job.title}`,
              description: `Labor: $${(laborCents / 100).toFixed(2)} + Platform Fee (${Math.round(feeRate * 100)}%): $${(feeCents / 100).toFixed(2)}`
                + (expenseCents > 0
                  ? ` + Expense allowance (unused is refunded): $${(expenseCents / 100).toFixed(2)}`
                    + (expenseFeeCents > 0 ? ` + Processing (${Math.round(expenseProcessingRate(organizer?.plan_tier) * 100)}%): $${(expenseFeeCents / 100).toFixed(2)}` : '')
                  : '')
                + `\nContractor: ${contractor.full_name}`,
            },
            unit_amount: amountInCents,
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      // Save the card for approved overtime (hourly) and tie the payment to a Stripe customer
      ...(organizer?.stripe_customer_id ? { customer: organizer.stripe_customer_id } : { customer_creation: 'always' as const }),
      ...(otCapCents > 0 ? { payment_intent_data: { setup_future_usage: 'off_session' as const } } : {}),
      custom_text: { submit: { message: checkoutConsentText(job.rate_type, laborCents) } },
      // Stripe's own Terms checkbox, recorded on the session. Needs the Terms URL set in Stripe (Settings > Public details).
      ...(process.env.STRIPE_REQUIRE_TOS === 'true' ? { consent_collection: { terms_of_service: 'required' as const } } : {}),
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: application.id,
      expires_at: Math.floor(Date.now() / 1000) + (30 * 60), // Expires in 30 minutes
      metadata: {
        application_id: application.id,
        job_id: job.id,
        organizer_id: user.id,
        contractor_id: contractor.id,
        type: 'job_booking_payment',
        labor_cents: String(laborCents),
        fee_cents: String(feeCents),
        expense_cents: String(expenseCents),
        expense_fee_cents: String(expenseFeeCents),
        overtime_cap_cents: String(otCapCents),
      }
    })

    const consentText = checkoutConsentText(job.rate_type, laborCents)
    await logAudit(supabaseAdmin, {
      event: 'checkout_started', actor: { type: 'user', id: user.id }, applicationId: application.id, jobId: job.id,
      stripeId: session.id, ctx: requestContext(req),
      details: {
        amount_cents: amountInCents, labor_cents: laborCents, fee_cents: feeCents, expense_cents: expenseCents,
        expense_fee_cents: expenseFeeCents, overtime_cap_cents: otCapCents, saves_card: otCapCents > 0,
        authorization_text: consentText, authorization_sha256: sha256(consentText),
        stripe_terms_checkbox: process.env.STRIPE_REQUIRE_TOS === 'true',
      },
    })
    return NextResponse.json({ url: session.url })

  } catch (error: any) {
    console.error('Funding Error:', error.message)
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 })
  }
}