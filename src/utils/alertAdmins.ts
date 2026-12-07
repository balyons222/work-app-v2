// Server only: email FxD admins about something that needs a person (failed refund, dispute to decide).
// Never throws. If ADMIN_EMAILS isn't set, the alert is only logged.
import { sendNoticeEmail } from '@/src/utils/deliverNotice'
import { getAdminEmails } from '@/src/config/admin'

export async function alertAdmins(subject: string, message: string, details?: [string, string][]) {
  const to = getAdminEmails()
  if (to.length === 0) {
    console.error(`[admin alert] ADMIN_EMAILS is not set; nobody was emailed: ${subject}`)
    return
  }
  await sendNoticeEmail(to, {
    userId: '',
    title: subject,
    message,
    details,
    link: '/admin',
    cta: 'Open admin',
    type: 'info',
  })
}
