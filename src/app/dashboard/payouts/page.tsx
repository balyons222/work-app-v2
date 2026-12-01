'use client'

import { useState, useEffect } from 'react'
import { createClient } from '@/src/utils/supabase/client'
import StripeConnectButton from '@/src/components/StripeConnectButton'

export default function PayoutsPage() {
  const [loading, setLoading] = useState(true)
  const [payoutsEnabled, setPayoutsEnabled] = useState(false)
  const supabase = createClient()

  useEffect(() => {
    async function loadProfile() {
      const { data: { user } } = await supabase.auth.getUser()
      if (user) {
        // Same source as the dashboard's Get Paid tile, so both pages always agree
        const { data } = await supabase
          .from('my_profile')
          .select('payouts_enabled')
          .eq('id', user.id)
          .single()

        setPayoutsEnabled(data?.payouts_enabled === true)
      }
      setLoading(false)
    }
    loadProfile()
  }, [])

  return (
    <div className="min-h-screen bg-slate-50 py-12 px-4">
      <div className="max-w-3xl mx-auto">
        <h1 className="text-3xl font-black text-primary mb-8">Payouts Dashboard</h1>

        {loading ? (
          <div className="bg-white p-8 rounded-2xl border border-slate-200 shadow-sm animate-pulse h-32" />
        ) : payoutsEnabled ? (
          <div className="bg-white p-8 rounded-2xl border-2 border-green-500 shadow-sm flex flex-col sm:flex-row sm:items-center gap-4">
            <div className="h-12 w-12 shrink-0 bg-green-100 rounded-full flex items-center justify-center text-green-600 text-xl font-bold">✓</div>
            <div className="flex-1">
              <h2 className="text-xl font-bold text-slate-900">Bank Account Connected</h2>
              <p className="text-slate-500 font-medium">You are fully set up to receive direct deposits for your completed gigs.</p>
            </div>
            <StripeConnectButton isConnected />
          </div>
        ) : (
          <div className="bg-white p-8 rounded-2xl border border-slate-200 shadow-sm">
            <h2 className="text-xl font-bold text-slate-900 mb-2">Connect Your Bank</h2>
            <p className="text-slate-500 mb-6 font-medium">Set up your Stripe Connect profile to verify your identity and link a bank account for direct deposits.</p>
            <StripeConnectButton isConnected={false} />
          </div>
        )}
      </div>
    </div>
  )
}
