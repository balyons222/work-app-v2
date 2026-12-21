import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'
import { buildStatements, isDate, receiptFileName, RECEIPTS_BUCKET, settledApplicationIds, viewerRole, type StatementRole } from '@/src/utils/statements'
import { buildZip } from '@/src/utils/zip'

/**
 * All receipts as one ZIP, named to match the CSV's "Receipt file" column.
 *   GET ?as=organizer|contractor&from=YYYY-MM-DD&to=YYYY-MM-DD   settled bookings in a date range
 *   GET ?booking=<application id>                               one booking
 * The ZIP is saved to the private "exports" bucket (one file per user, overwritten) and the browser is
 * sent to a short-lived download link, which avoids the hosting limit on response size.
 */
const EXPORTS_BUCKET = 'exports'
const MAX_FILES = 300
const MAX_BYTES = 45 * 1024 * 1024

export async function GET(req: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const q = url.searchParams
  const back = (notice: string) => {
    const dest = new URL('/statements', url.origin)
    for (const k of ['as', 'from', 'to']) if (q.get(k)) dest.searchParams.set(k, q.get(k)!)
    dest.searchParams.set('notice', notice)
    return NextResponse.redirect(dest, 303)
  }

  try {
    const admin = createAdminClient()
    let ids: string[]
    let label: string
    const booking = q.get('booking')
    if (booking) {
      if (!/^[0-9a-f-]{36}$/i.test(booking)) return back('not-found')
      ids = [booking]
      label = `booking-${booking.slice(0, 8)}`
    } else {
      const as: StatementRole = q.get('as') === 'contractor' ? 'contractor' : 'organizer'
      const from = q.get('from'), to = q.get('to')
      if (!isDate(from) || !isDate(to) || from > to) return back('bad-range')
      ids = await settledApplicationIds(admin, user.id, as, from, to)
      label = `${from}-to-${to}`
    }

    const statements = (await buildStatements(admin, ids))
      .filter(s => viewerRole(s, user.id, isAdminEmail(user.email)) !== null)
    const wanted = statements.flatMap(s => s.costs.filter(c => c.receiptPath).map(c => ({ path: c.receiptPath!, name: receiptFileName(s, c)! })))
    if (wanted.length === 0) return back('no-receipts')
    if (wanted.length > MAX_FILES) return back('too-many')

    const files: { name: string; data: Uint8Array }[] = []
    let bytes = 0
    for (const w of wanted) {
      const { data, error } = await admin.storage.from(RECEIPTS_BUCKET).download(w.path)
      if (error || !data) { console.error('[statements] receipt missing', w.path, error?.message); continue }
      const buf = new Uint8Array(await data.arrayBuffer())
      bytes += buf.length
      if (bytes > MAX_BYTES) return back('too-large')
      files.push({ name: w.name, data: buf })
    }
    if (files.length === 0) return back('no-receipts')

    const zip = buildZip(files)
    const path = `${user.id}/receipts.zip`
    const { error: upError } = await admin.storage.from(EXPORTS_BUCKET).upload(path, zip, { contentType: 'application/zip', upsert: true })
    if (upError) throw new Error(upError.message)
    const { data: signed, error: signError } = await admin.storage.from(EXPORTS_BUCKET)
      .createSignedUrl(path, 600, { download: `fxd-receipts-${label}.zip` })
    if (signError || !signed?.signedUrl) throw new Error(signError?.message || 'Could not sign download')
    return NextResponse.redirect(signed.signedUrl, 303)
  } catch (err: any) {
    console.error('[statements] receipts download failed', err?.message)
    return back('failed')
  }
}
