import { NextResponse } from 'next/server'
import { createClient } from '@/src/utils/supabase/server'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { isAdminEmail } from '@/src/config/admin'
import { RECEIPTS_BUCKET } from '@/src/utils/statements'

// Open one receipt from a statement: GET ?id=<expense id>. Its contractor, its organizer or an FxD admin only.
export async function GET(req: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const id = new URL(req.url).searchParams.get('id') || ''
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const admin = createAdminClient()
  const { data: exp } = await admin.from('expenses').select('receipt_path, contractor_id, organizer_id').eq('id', id).maybeSingle()
  if (!exp || (exp.contractor_id !== user.id && exp.organizer_id !== user.id && !isAdminEmail(user.email))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  if (!exp.receipt_path) return NextResponse.json({ error: 'No receipt attached' }, { status: 404 })
  const { data, error } = await admin.storage.from(RECEIPTS_BUCKET).createSignedUrl(exp.receipt_path, 300)
  if (error || !data?.signedUrl) return NextResponse.json({ error: 'Could not open receipt' }, { status: 500 })
  return NextResponse.redirect(data.signedUrl, 303)
}
