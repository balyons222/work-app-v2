import { NextResponse } from 'next/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { settleExpiredNoShows } from '@/src/utils/cancellation'
import { releaseDueSubmissions } from '@/src/utils/autoRelease'
import { sendHoursReminders } from '@/src/utils/hoursReminders'

// Daily (vercel.json):
//   1. Refund no-show reports nobody disputed within the window
//   2. Release pay for submitted hours the organizer didn't approve, adjust or dispute in time
//   3. Remind people when a role is over and nobody has submitted hours
// Vercel sends "Authorization: Bearer $CRON_SECRET". Without CRON_SECRET set, this refuses every call.
export const maxDuration = 300

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const admin = createAdminClient()
  const noShows = await settleExpiredNoShows(admin)
  const releases = await releaseDueSubmissions(admin)
  const reminders = await sendHoursReminders(admin)
  return NextResponse.json({
    noShows: { settled: noShows.filter(r => r.ok).length, failed: noShows.filter(r => !r.ok) },
    releases: { released: releases.filter(r => r.ok).length, failed: releases.filter(r => !r.ok) },
    reminders: { sent: reminders.filter(r => r.ok).length, failed: reminders.filter(r => !r.ok) },
  })
}
