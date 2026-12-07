import { NextResponse } from 'next/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { settleExpiredNoShows } from '@/src/utils/cancellation'

// Daily (vercel.json): refund no-show reports nobody disputed within the window.
// Vercel sends "Authorization: Bearer $CRON_SECRET". Without CRON_SECRET set, this refuses every call.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const results = await settleExpiredNoShows(createAdminClient())
  return NextResponse.json({ settled: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok) })
}
