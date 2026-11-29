// FxD Events platform admins, by sign-in email. Used by /admin and the admin API routes (server only).
//
// Set ADMIN_EMAILS in the environment (Vercel: Production and Preview; locally: .env.local) as a
// comma-separated list. Not a NEXT_PUBLIC_ variable, so it never reaches the browser.
// If it's missing, nobody is an admin (fails closed).

function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean)
}

export function isAdminEmail(email: string | null | undefined): boolean {
  return !!email && adminEmails().includes(email.toLowerCase())
}

export function getAdminEmails(): string[] {
  return adminEmails()
}
