// Server only: append to the evidence log (public.audit_events). Never throws: a logging failure must not
// break a payment, but it is reported loudly so a gap in the record is noticed.
import { createHash } from 'crypto'
import { createAdminClient } from '@/src/utils/supabase/admin'
import type { AuditEvent } from '@/src/config/audit'

type Admin = ReturnType<typeof createAdminClient>

export type AuditActor =
  | { type: 'user'; id: string }
  | { type: 'admin'; id?: string | null }
  | { type: 'system' }
  | { type: 'stripe' }

/** Who made the request: IP and browser, as seen by the server. */
export type AuditContext = { ip?: string | null; userAgent?: string | null }

export function requestContext(req: Request): AuditContext {
  const fwd = req.headers.get('x-forwarded-for')
  const ip = (fwd ? fwd.split(',')[0] : req.headers.get('x-real-ip'))?.trim() || null
  return { ip, userAgent: req.headers.get('user-agent')?.slice(0, 500) || null }
}

/** Fingerprint of text a user was shown, so the exact wording can be proven later. */
export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

export async function logAudit(admin: Admin, e: {
  event: AuditEvent
  actor: AuditActor
  applicationId?: string | null
  jobId?: string | null
  stripeId?: string | null
  ctx?: AuditContext
  details?: Record<string, unknown>
}) {
  try {
    const { error } = await admin.from('audit_events').insert({
      event: e.event,
      actor_type: e.actor.type,
      actor_id: 'id' in e.actor ? e.actor.id ?? null : null,
      application_id: e.applicationId ?? null,
      job_id: e.jobId ?? null,
      stripe_id: e.stripeId ?? null,
      ip: e.ctx?.ip ?? null,
      user_agent: e.ctx?.userAgent ?? null,
      details: (e.details ?? {}) as any,
    })
    if (error) console.error('[audit] FAILED to record', e.event, e.applicationId, error.message)
  } catch (err: any) {
    console.error('[audit] FAILED to record', e.event, e.applicationId, err?.message)
  }
}
