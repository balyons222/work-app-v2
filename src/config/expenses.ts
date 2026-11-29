// Expense reimbursements: shared by the role form, the funding preview, the Stripe routes and /api/expenses.
import { isOrganizerHub } from '@/src/config/subscriptions'

export const EXPENSE_CATEGORIES = [
  { value: 'mileage', label: 'Mileage' },
  { value: 'parking_tolls', label: 'Parking & tolls' },
  { value: 'meals', label: 'Meals' },
  { value: 'supplies', label: 'Supplies & equipment' },
  { value: 'lodging', label: 'Lodging' },
  { value: 'other', label: 'Other' },
] as const

export type ExpenseCategory = typeof EXPENSE_CATEGORIES[number]['value']

export const expenseCategoryLabel = (value: string) =>
  EXPENSE_CATEGORIES.find(c => c.value === value)?.label ?? value

// Every expense needs a receipt except mileage, which is claimed as miles x the IRS rate
// (rates live in the mileage_rates table; admins add a row when the IRS changes it).
export const receiptRequired = (category: string) => category !== 'mileage'
// "Other" must say what it was
export const descriptionRequired = (category: string) => category === 'other'

// Safeguard against disguising pay as expenses: a role's allowance can be at most the greater of
// $150 or 50% of its estimated labor, unless FxD approves more for that role.
// Enforced by the jobs_expense_allowance_cap trigger (supabase/sql/2026-11-28_expense-safeguards.sql).
export const EXPENSE_CAP_MIN_USD = 150
export const EXPENSE_CAP_LABOR_SHARE = 0.5

export function defaultExpenseCapUsd(laborUsd: number): number {
  return Math.max(EXPENSE_CAP_MIN_USD, Math.round(laborUsd * EXPENSE_CAP_LABOR_SHARE * 100) / 100)
}

export function roleLaborUsd(job: { rate?: number | null; rate_type?: string | null; estimated_hours?: number | null }) {
  const rate = Number(job.rate || 0)
  return job.rate_type === 'hourly' ? rate * Number(job.estimated_hours || 0) : rate
}

// Largest allowance per role even with FxD approval (matches the SQL checks)
export const MAX_EXPENSE_ALLOWANCE_USD = 5000

// Mileage rate (cents per mile) in effect on a date, from mileage_rates rows
export function mileageRateOn(rates: { effective_date: string; cents_per_mile: number }[], date: string): number | null {
  const applicable = rates
    .filter(r => r.effective_date <= date)
    .sort((a, b) => (a.effective_date < b.effective_date ? 1 : -1))[0]
  return applicable ? Number(applicable.cents_per_mile) : null
}

// No platform fee on reimbursements. Basic organizers pay a small processing charge on the allowance
// to cover card fees; Organizer Hub doesn't. Unused allowance (and its share of this charge) is refunded.
export const EXPENSE_PROCESSING_RATE = 0.03

export function expenseProcessingRate(planTier: string | null | undefined): number {
  return isOrganizerHub(planTier) ? 0 : EXPENSE_PROCESSING_RATE
}

// What the organizer is charged for a role's allowance at funding time, in cents
export function expenseFunding(allowanceUsd: number | null | undefined, planTier: string | null | undefined) {
  const expenseCents = Math.max(0, Math.round(Number(allowanceUsd || 0) * 100))
  const expenseFeeCents = Math.round(expenseCents * expenseProcessingRate(planTier))
  return { expenseCents, expenseFeeCents }
}

export const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`
