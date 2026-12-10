import { NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { MAX_SUBMITTED_HOURS, usd } from '@/src/config/hours'
import { logAudit, requestContext } from '@/src/utils/audit'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any,
})

/**
 * Organizer pays for approved hours beyond what was paid at hiring, through Checkout.
 * Used when the saved card can't be charged automatically or the extra is above the authorized cap.
 * The webhook records the charge (type 'overtime_funding'); then Release Pay completes as usual.
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await req.json().catch(() => ({}))
    const applicationId = typeof body.applicationId === 'string' ? body.applicationId : ''
    const hours = Math.round(Number(body.hours) * 100) / 100
    if (!applicationId || !Number.isFinite(hours) || hours <= 0 || hours > MAX_SUBMITTED_HOURS) {
      return NextResponse.json({ error: 'Enter the hours you are approving.' }, { status: 400 })
    }

    const admin = createAdminClient()
    const { data } = await admin.from('applications')
      .select('id, status, funding_status, payment_status, funded_labor_cents, funded_amount_cents, funded_expense_cents, funded_expense_fee_cents, overtime_charge_id, jobs ( id, title, rate, rate_type, organizer_id, event_id, events ( title ) )')
      .eq('id', applicationId).maybeSingle()
    const app = data as any
    const job = Array.isArray(app?.jobs) ? app.jobs[0] : app?.jobs
    if (!app || !job || job.organizer_id !== user.id) return NextResponse.json({ error: 'Role not found' }, { status: 404 })
    if (app.status !== 'approved' || app.funding_status !== 'funded' || app.payment_status === 'paid') {
      return NextResponse.json({ error: 'This role isn’t waiting on a payment.' }, { status: 400 })
    }
    if (job.rate_type !== 'hourly') return NextResponse.json({ error: 'Extra hours only apply to hourly roles.' }, { status: 400 })
    if (app.overtime_charge_id) return NextResponse.json({ error: 'Extra hours were already paid for this role. Contact support to change them.' }, { status: 400 })
    if (!app.funded_labor_cents || !app.funded_amount_cents) {
      return NextResponse.json({ error: 'This older booking can’t take extra hours online. Contact support.' }, { status: 400 })
    }

    const fundedLabor: number = app.funded_labor_cents
    const fundedFee = app.funded_amount_cents - fundedLabor - (app.funded_expense_cents || 0) - (app.funded_expense_fee_cents || 0)
    const extraLaborCents = Math.round(job.rate * hours * 100) - fundedLabor
    if (extraLaborCents <= 0) return NextResponse.json({ error: 'These hours are covered by what you already paid.' }, { status: 400 })
    const feeCents = Math.round(extraLaborCents * fundedFee / fundedLabor)
    const totalCents = extraLaborCents + feeCents
    if (totalCents < 50) return NextResponse.json({ error: 'The extra amount is too small to charge. Approve the hours you paid for.' }, { status: 400 })

    const event = Array.isArray(job.events) ? job.events[0] : job.events
    const baseUrl = (process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000').replace(/\/$/, '')
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: `Extra hours: ${job.title}`,
            description: `${hours} approved hours at $${job.rate}/hr. Extra labor ${usd(extraLaborCents)} + platform fee ${usd(feeCents)}${event?.title ? `\nEvent: ${event.title}` : ''}`,
          },
          unit_amount: totalCents,
        },
        quantity: 1,
      }],
      success_url: `${baseUrl}/dashboard/event/${job.event_id}?overtime=paid`,
      cancel_url: `${baseUrl}/dashboard/event/${job.event_id}`,
      client_reference_id: app.id,
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      metadata: {
        type: 'overtime_funding',
        application_id: app.id,
        organizer_id: user.id,
        hours: String(hours),
        labor_cents: String(extraLaborCents),
        fee_cents: String(feeCents),
      },
    })
    await logAudit(admin, {
      event: 'overtime_checkout_started', actor: { type: 'user', id: user.id }, applicationId: app.id, jobId: job.id,
      stripeId: session.id, ctx: requestContext(req),
      details: { hours, extra_labor_cents: extraLaborCents, fee_cents: feeCents, total_cents: totalCents },
    })
    return NextResponse.json({ url: session.url })
  } catch (err: any) {
    console.error('[fund-overtime] error:', err?.message)
    return NextResponse.json({ error: 'Could not start the payment. Please try again.' }, { status: 500 })
  }
}
