import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { PayoutError, releasePayout } from '@/src/utils/releasePayout'
import { requestContext } from '@/src/utils/audit'

/**
 * Organizer releases pay. Body: { applicationId, hours?, amountCents?, adjustReason? }
 *   hours        hourly: the hours being approved (defaults to the logged hours)
 *   amountCents  flat-rate: pay less than the full rate
 * The release logic (overtime, transfers, refunds, ledger, email) lives in src/utils/releasePayout.ts.
 */
export async function POST(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new PayoutError('Unauthorized', 401)

    const body = await req.json().catch(() => ({}))
    if (!body?.applicationId) throw new PayoutError('Application ID is required')

    const result = await releasePayout(createAdminClient(), {
      applicationId: body.applicationId,
      actor: { kind: 'organizer', userId: user.id },
      hours: body.hours == null ? null : Number(body.hours),
      amountCents: body.amountCents == null ? null : Number(body.amountCents),
      adjustReason: typeof body.adjustReason === 'string' ? body.adjustReason : '',
      audit: { ctx: requestContext(req) },
    })
    return NextResponse.json({ success: true, transferId: result.transferId })
  } catch (err: any) {
    if (err instanceof PayoutError) {
      return NextResponse.json({ error: err.message, code: err.code, ...(err.extra || {}) }, { status: err.status })
    }
    console.error('Payout Release Error:', err)
    // Don't leak raw Stripe/DB errors to the client
    return NextResponse.json({ error: 'An unexpected error occurred while processing the payout.' }, { status: 500 })
  }
}
