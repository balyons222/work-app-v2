// Admin only (server component): how much of the platform's Stripe balance is FxD's to withdraw.
// Reads only. It never moves money: payouts to FxD's bank are made by hand in the Stripe Dashboard.
//
//   Withdrawable = available − (held for unfinished bookings + reserve − pending), between 0 and available
//
// Held = the full charge of every booking that's paid but not yet released or settled (a cancellation
// can still refund all of it, fee included), plus extra hours paid for but not yet transferred.
import Stripe from 'stripe'
import type { ReactNode } from 'react'
import { createAdminClient } from '@/src/utils/supabase/admin'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY as string, {
  apiVersion: '2023-10-16' as any, // Keep aligned with fund-job + webhook
})

// Booking states where the organizer's money is still in the platform balance (see dashboard HELD_STATES)
const HELD_STATES = ['funded', 'no_show_reported', 'disputed', 'settling']
const MAX_LEGACY_LOOKUPS = 25

const usd = (cents: number) => `${cents < 0 ? '−' : ''}$${(Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const usdOf = (list: { amount: number; currency: string }[] | undefined) =>
  (list || []).filter(b => b.currency === 'usd').reduce((sum, b) => sum + b.amount, 0)

export function reserveCents(): number {
  const n = Number(process.env.PLATFORM_RESERVE_USD)
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0
}

export default async function AdminStripeBalance() {
  const admin = createAdminClient()

  // 1. What's owed: bookings paid but not finished
  const { data: rows, error } = await admin
    .from('applications')
    .select('id, funded_amount_cents, stripe_charge_id, overtime_charge_id, overtime_labor_cents, overtime_fee_cents')
    .in('funding_status', HELD_STATES)
    .or('payment_status.is.null,payment_status.neq.paid')
  if (error) return <Shell><p className="text-sm text-red-700">Couldn&apos;t read bookings: {error.message}</p></Shell>

  let heldCents = 0
  const legacy: { id: string; charge: string | null }[] = []
  for (const r of rows || []) {
    if (r.funded_amount_cents) heldCents += r.funded_amount_cents
    else legacy.push({ id: r.id, charge: r.stripe_charge_id })
    if (r.overtime_charge_id) heldCents += (r.overtime_labor_cents || 0) + (r.overtime_fee_cents || 0)
  }
  // Older bookings didn't record the amount paid: read it from Stripe
  let unknown = 0
  for (const [i, l] of legacy.entries()) {
    if (!l.charge || i >= MAX_LEGACY_LOOKUPS) { unknown++; continue }
    try {
      const ch = await stripe.charges.retrieve(l.charge)
      heldCents += ch.amount - ch.amount_refunded
    } catch { unknown++ }
  }

  // 2. What Stripe holds
  let availableCents = 0, pendingCents = 0
  try {
    const bal = await stripe.balance.retrieve()
    availableCents = usdOf(bal.available)
    pendingCents = usdOf(bal.pending)
  } catch (err: any) {
    return <Shell><p className="text-sm text-red-700">Couldn&apos;t read the Stripe balance: {String(err?.message || 'unknown error')}</p></Shell>
  }

  // 3. What's FxD's
  const reserve = reserveCents()
  const totalCents = availableCents + pendingCents
  const coverCents = totalCents - heldCents            // after paying everyone owed
  const withdrawCents = Math.max(0, Math.min(availableCents, coverCents - reserve))
  const short = coverCents < 0
  const belowReserve = !short && coverCents < reserve

  const lines: [string, string, string?][] = [
    ['Available in Stripe', usd(availableCents), 'can be paid out now'],
    ['Pending in Stripe', usd(pendingCents), 'recent charges, available in a few days'],
    ['Held for unfinished bookings', `− ${usd(heldCents)}`, `${(rows || []).length} booking${(rows || []).length === 1 ? '' : 's'} paid but not yet released or settled`],
    ['Reserve', `− ${usd(reserve)}`, reserve ? 'for refunds and card disputes (PLATFORM_RESERVE_USD)' : 'not set: add PLATFORM_RESERVE_USD in Vercel'],
  ]

  return (
    <Shell>
      <div className="grid sm:grid-cols-[1fr_auto] gap-6 items-start">
        <dl className="text-sm grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2">
          {lines.map(([label, value, hint]) => (
            <div key={label} className="contents">
              <dt><span className="font-bold text-gray-900">{label}</span>{hint && <span className="block text-gray-500 text-xs">{hint}</span>}</dt>
              <dd className="text-right font-mono tabular-nums text-gray-900">{value}</dd>
            </div>
          ))}
        </dl>
        <div className={`rounded-xl p-4 sm:w-56 ${short ? 'bg-red-50 border border-red-200' : 'bg-emerald-50 border border-emerald-200'}`}>
          <p className="text-xs font-bold text-gray-600">FxD can withdraw today</p>
          <p className="text-3xl font-black text-gray-900 tabular-nums">{usd(withdrawCents)}</p>
          <p className="text-xs text-gray-600 mt-1">Pay out by hand: Stripe → Balances → Pay out.</p>
        </div>
      </div>

      {short && (
        <p className="mt-4 text-sm bg-red-50 border border-red-200 text-red-800 rounded-lg p-3" role="alert">
          <strong>Stripe holds {usd(-coverCents)} less than FxD owes.</strong> Contractor payouts and refunds can fail
          with &ldquo;insufficient funds&rdquo;. Add funds in Stripe (Balances → Add to balance) and don&apos;t withdraw anything until this clears.
        </p>
      )}
      {belowReserve && (
        <p className="mt-4 text-sm bg-amber-50 border border-amber-200 text-amber-900 rounded-lg p-3" role="status">
          Everyone owed is covered, but the cushion is {usd(reserve - coverCents)} below the reserve. Don&apos;t withdraw until fees build it back up.
        </p>
      )}
      {unknown > 0 && (
        <p className="mt-4 text-sm text-amber-900" role="status">
          {unknown} older booking{unknown === 1 ? '' : 's'} had no recorded amount and couldn&apos;t be read from Stripe, so {unknown === 1 ? 'it isn’t' : 'they aren’t'} counted above.
          Treat the withdrawable amount as too high.
        </p>
      )}
      <p className="mt-4 text-xs text-gray-500">
        Counts each unfinished booking&apos;s full charge, fee included, since a cancellation can still refund all of it.
        Stripe&apos;s own fees and past refunds are already reflected in the balance. For accounting, use Stripe → Reports → Balance.
      </p>
    </Shell>
  )
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <section className="bg-white rounded-2xl shadow-sm border border-gray-200 p-6 mb-8">
      <h2 className="text-xl font-black text-gray-900 mb-1">FxD&apos;s money in Stripe</h2>
      <p className="text-sm text-gray-500 mb-4">What&apos;s in the platform balance, what&apos;s owed to organizers and contractors, and what&apos;s FxD&apos;s to withdraw.</p>
      {children}
    </section>
  )
}
