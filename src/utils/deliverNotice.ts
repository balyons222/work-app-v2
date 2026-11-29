// Server only: write an in-app notification and send the branded email.
// Failures are logged, never thrown: callers have already done the thing being announced.
import { Resend } from 'resend'
import { createAdminClient } from '@/src/utils/supabase/admin'
import { emailHtml, inAppMessage, type Notice } from '@/src/utils/notifyEmail'

const resend = new Resend(process.env.RESEND_API_KEY)
type Admin = ReturnType<typeof createAdminClient>

// opts.email = false: in-app notice only (e.g. the user already has an email about the same thing)
export async function deliverNotice(admin: Admin, n: Notice, opts: { email?: boolean } = {}) {
  try {
    const { error } = await admin.from('notifications').insert({
      user_id: n.userId, title: n.title, message: inAppMessage(n), link: n.link, type: n.type, is_read: false,
    })
    if (error) console.error('[notice] in-app insert failed:', error.message)
    if (opts.email === false) return

    const { data: target } = await admin.auth.admin.getUserById(n.userId)
    const email = target?.user?.email
    if (email) await sendNoticeEmail(email, n)
  } catch (err: any) {
    console.error('[notice] failed:', err?.message)
  }
}

// Email only (e.g. to FxD admins, who may not have a notifications row)
export async function sendNoticeEmail(to: string | string[], n: Notice) {
  try {
    await resend.emails.send({
      from: 'FxD Events <hello@fxdevents.com>',
      to,
      subject: n.subject || n.title,
      html: emailHtml(n),
    })
  } catch (err: any) {
    console.error('[notice] email failed:', err?.message)
  }
}
