'use client'

import { useEffect, useState, Suspense } from 'react'
import { createClient } from '@/src/utils/supabase/client'
import Link from 'next/link'
import toast from 'react-hot-toast'
import { notify } from '@/src/utils/notifications'
import TermsModal from '@/src/components/TermsModal'
import ChatWindow from '@/src/components/ChatWindow'
import ExpenseModal from '@/src/components/ExpenseModal'
import NoShowNotice from '@/src/components/NoShowNotice'
import SubmitHoursCard from '@/src/components/SubmitHoursCard'
import StripeConnectButton from '@/src/components/StripeConnectButton'
import Image from 'next/image'
import { useRouter, useSearchParams } from 'next/navigation'
import { useDialog } from '@/src/utils/useDialog'

function DashboardContent() {
  const [profile, setProfile] = useState<any>(null)
  
  // NEW: Track the user's SaaS tier explicitly
  const [userTier, setUserTier] = useState<string>('basic')
  
  const [events, setEvents] = useState<any[]>([])
  const [activeTab, setActiveTab] = useState('overview')
  const [myApps, setMyApps] = useState<any[]>([])
  // What each paid job actually paid out (payouts ledger), keyed by application id
  const [payoutsByApp, setPayoutsByApp] = useState<Record<string, { net: number; reimbursed: number }>>({})
  const [invites, setInvites] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [isCreating, setIsCreating] = useState(false)
  const [showTerms, setShowTerms] = useState(false)
  const isStripeConnected = profile?.payouts_enabled === true
  
  // Event Form State
  const [title, setTitle] = useState('')
  const [location, setLocation] = useState('')
  const [date, setDate] = useState('')
  const [budget, setBudget] = useState('')
  const [website, setWebsite] = useState('')
  const [description, setDescription] = useState('')
  const [pocName, setPocName] = useState('')
  const [pocPhone, setPocPhone] = useState('')
  const [visibility, setVisibility] = useState('public')

  // Review & Chat State
  const [reviewModalOpen, setReviewModalOpen] = useState(false)
  const reviewDialogRef = useDialog(() => setReviewModalOpen(false), reviewModalOpen)
  const [reviewTarget, setReviewTarget] = useState<any>(null)
  const [rating, setRating] = useState(5)
  const [comment, setComment] = useState('')
  const [activeChat, setActiveChat] = useState<{ id: string, name: string } | null>(null)
  const [expenseApp, setExpenseApp] = useState<any>(null)
  const [unreadCount, setUnreadCount] = useState(0)

  const supabase = createClient()
  const router = useRouter()
const searchParams = useSearchParams();
const successParam = searchParams.get('success');

// NEW: Sync Stripe state when returning from onboarding
useEffect(() => {
  if (successParam === 'true') {
    const syncStripe = async () => {
      const toastId = toast.loading('Verifying secure connection...');
      try {
        await fetch('/api/stripe/sync', { method: 'POST' });
        toast.success('Bank connection verified!', { id: toastId });
        
        // Clean up the URL so it doesn't re-run on page refresh
        router.replace('/dashboard');
        
        // Refresh the dashboard UI
        loadDashboardData();
      } catch (error) {
        toast.error('Failed to sync bank status.', { id: toastId });
      }
    };
    syncStripe();
  }
}, [successParam, router]);
  useEffect(() => {
    loadDashboardData()
  }, [])

  // Global Notification Listener
  useEffect(() => {
    if (!profile?.id) return

    const channel = supabase
      .channel('dashboard_notifications')
      .on('postgres_changes', 
        { event: 'INSERT', schema: 'public', table: 'messages' }, 
        (payload) => {
          if (payload.new.sender_id !== profile.id) {
            setUnreadCount(prev => prev + 1)
            toast('New message received! 💬', {
              duration: 4000,
              position: 'top-right',
              style: { background: '#333', color: '#fff', fontWeight: 'bold' },
            })
          }
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  }, [profile?.id])

  async function loadDashboardData() {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) {
        router.push('/login')
        return
      }

      const { data: profileData } = await supabase.from('my_profile').select('*').eq('id', user.id).single()
      setProfile(profileData)
      
      // Store tier in explicit state for easier limit checking
      if (profileData) {
         setUserTier(profileData.plan_tier || 'basic')
      }

      // --- ORGANIZER DATA FETCH ---
      if (profileData?.role?.toLowerCase() === 'organizer') {
        const { data: eventsData } = await supabase
          .from('events')
          .select('*, jobs(id, rate)')
          .eq('organizer_id', user.id)
          .order('event_date', { ascending: true })

        setEvents(eventsData?.map(event => ({
          ...event,
          committed_spend: event.jobs?.reduce((sum: number, job: any) => sum + (job.rate || 0), 0) || 0,
          remaining_budget: (event.budget || 0) - (event.jobs?.reduce((sum: number, job: any) => sum + (job.rate || 0), 0) || 0)
        })) || [])
      }

      // --- CONTRACTOR DATA FETCH ---
      const userRole = profileData?.role?.toLowerCase() || ''
      if (userRole.includes('contractor') || userRole.includes('worker')) {
        
        const { data: invitesData } = await supabase
          .from('event_invitations')
          .select(`
            id, status, 
            event_id, job_id,
            events ( id, title, location, event_date, organizer_id, profiles:organizer_id (full_name) ),
            jobs ( id, title, rate, events ( title, location, event_date, profiles:organizer_id (full_name) ) )
          `)
          .eq('invitee_id', user.id)
        
        const activeInvites = (invitesData || []).filter(i => (i.status || '').toLowerCase() === 'pending')
        setInvites(activeInvites)
        
        const { data: appsData } = await supabase
          .from('applications')
          .select(`
            *,
            jobs (
              id, title, rate, rate_type, estimated_hours, start_date, start_time, end_date, organizer_id, expense_allowance, expense_categories, expense_notes,
              events ( title, location, event_date, poc_name, poc_phone ),
              profiles:organizer_id (full_name),
              reviews ( reviewer_id ) 
            )
          `)
          .eq('applicant_id', user.id)
          .order('created_at', { ascending: false })

        setMyApps(appsData || [])

        // Paid amounts for Job History: pay and reimbursements are shown apart (only pay is 1099 income)
        const { data: payoutRows } = await supabase
          .from('payouts')
          .select('application_id, net_amount, reimbursement_amount')
          .eq('contractor_id', user.id)
        const paid: Record<string, { net: number; reimbursed: number }> = {}
        for (const p of payoutRows || []) {
          if (!p.application_id) continue
          const prev = paid[p.application_id] || { net: 0, reimbursed: 0 }
          paid[p.application_id] = {
            net: prev.net + Number(p.net_amount || 0),
            reimbursed: prev.reimbursed + Number(p.reimbursement_amount || 0),
          }
        }
        setPayoutsByApp(paid)
      }
    } catch (err: any) {
      console.error('Dashboard Error:', err.message)
    } finally {
      setLoading(false)
    }
  }

  const handleManageSubscription = async () => {
    const toastId = toast.loading('Opening billing portal...')
    try {
      const response = await fetch('/api/stripe/portal', { method: 'POST' })
      const data = await response.json().catch(() => ({}))

      if (data.url) {
        window.location.href = data.url
      } else {
        throw new Error(data.error || 'Billing portal is temporarily unavailable.')
      }
    } catch (error: any) {
      toast.error(error?.message || 'Billing portal is temporarily unavailable.', { id: toastId })
    }
  }

  const handleOpenChat = async (jobId: string, applicationId: string, otherUserId: string, otherName: string) => {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return
    const { data: existingChat } = await supabase.from('conversations').select('id').eq('application_id', applicationId).maybeSingle()
    if (existingChat) {
      setActiveChat({ id: existingChat.id, name: otherName }); setUnreadCount(0);
    } else {
      const { data: newChat, error } = await supabase.from('conversations').insert({ job_id: jobId, application_id: applicationId, organizer_id: otherUserId, worker_id: user.id }).select().single()
      if (error && error.code === '23505') {
           const { data: retryChat } = await supabase.from('conversations').select('id').eq('application_id', applicationId).single()
           if (retryChat) setActiveChat({ id: retryChat.id, name: otherName })
      } else if (!error) { setActiveChat({ id: newChat.id, name: otherName }); setUnreadCount(0); }
    }
  }

  const handleCreateEventClick = () => { if (!profile?.accepted_tos_at) { setShowTerms(true); return; } setIsCreating(!isCreating) }

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault(); 
    
    const { data: { user } } = await supabase.auth.getUser(); 
    if (!user) return
    
    // ==========================================
    // SAAS LIMIT: 1 EVENT PER MONTH (BASIC)
    // ==========================================
    if (userTier !== 'organizer') {
      const limitToastId = toast.loading('Checking account limits...')
      
      // Get the first day of the current month
      const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString()
      
      // Count how many events this organizer created this month
      const { count, error: countError } = await supabase
        .from('events')
        .select('*', { count: 'exact', head: true })
        .eq('organizer_id', user.id)
        .gte('created_at', startOfMonth)

      if (countError) {
         toast.dismiss(limitToastId)
         toast.error('Could not verify account limits.')
         return
      }

      if (count !== null && count >= 1) {
        toast.dismiss(limitToastId)
        toast.error('Basic plan is limited to 1 event per month! Upgrade to Organizer Hub for unlimited.')
        router.push('/pricing')
        return // 🛑 Stops the function here
      }
      
      toast.dismiss(limitToastId)
    }
    // ==========================================

    const { error } = await supabase.from('events').insert({ 
      title, location, event_date: date, budget: parseFloat(budget), website, description, organizer_id: user.id, poc_name: pocName, poc_phone: pocPhone, visibility 
    })
    
    if (error) {
       toast.error('Failed to create event')
    } else { 
       toast.success('Event created!'); 
       setIsCreating(false); setTitle(''); setLocation(''); setDate(''); setBudget(''); 
       loadDashboardData(); 
    }
  }

  const handleDeleteEvent = async (eventId: string) => { if (!confirm("Are you sure?")) return; const { error } = await supabase.from('events').delete().eq('id', eventId); if (!error) { toast.success("Event deleted"); loadDashboardData(); } }

  // Viewing an invite doesn't accept it: applying does (the server marks the invitation accepted)
  const handleViewInvite = (invite: any) => {
    router.push(invite.job_id ? `/jobs/${invite.job_id}` : `/events/${invite.event_id}`)
  }

  const handleDeclineInvite = async (inviteId: string) => {
    const { error } = await supabase.from('event_invitations').update({ status: 'declined' }).eq('id', inviteId)
    if (error) return toast.error("Error updating invite")
    toast.success("Invite declined")
    setInvites(current => current.filter(i => i.id !== inviteId))
    notify({ kind: 'invite_declined', inviteId })
  }

  const openReviewModal = (job: any) => { setReviewTarget({ jobId: job.id, organizerId: job.organizer_id, eventName: job.events?.title }); setRating(5); setComment(''); setReviewModalOpen(true) }
  
  const submitReview = async () => {
    const { data: { user } } = await supabase.auth.getUser(); if (!user) return
    const { error } = await supabase.from('reviews').insert({ reviewer_id: user.id, reviewee_id: reviewTarget.organizerId, job_id: reviewTarget.jobId, rating, comment })
    if (!error) { toast.success('Review Submitted!'); notify({ kind: 'review', jobId: reviewTarget.jobId, revieweeId: reviewTarget.organizerId }); setReviewModalOpen(false); loadDashboardData() }
  }

  const handleDuplicateEvent = async (originalEventId: string) => {
    
    // Check tier limits for duplication too!
    if (userTier === 'basic') {
       const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString()
       const { count } = await supabase.from('events').select('*', { count: 'exact', head: true }).eq('organizer_id', profile.id).gte('created_at', startOfMonth)
       if (count !== null && count >= 1) {
          toast.error('Basic plan is limited to 1 event per month! Upgrade to Organizer Hub for unlimited.')
          router.push('/pricing')
          return 
       }
    }

    const newDateStr = window.prompt("Enter the date for the new event (YYYY-MM-DD):", "");
    if (!newDateStr) return; 

    try {
      const { data: originalEvent, error: fetchErr } = await supabase.from('events').select('*, jobs(*)').eq('id', originalEventId).single();
      if (fetchErr || !originalEvent) throw new Error("Could not fetch original event.");

      const { jobs, id, created_at, ...eventData } = originalEvent;
      
      const { data: newEvent, error: insertEventErr } = await supabase.from('events').insert({
          ...eventData,
          title: `${eventData.title} (Copy)`,
          event_date: newDateStr
        }).select().single();

      if (insertEventErr || !newEvent) throw new Error("Failed to duplicate the event.");

      if (jobs && jobs.length > 0) {
        const jobsToInsert = jobs.map((job: any) => {
          const { id, created_at, event_id, ...jobData } = job;
          return { ...jobData, event_id: newEvent.id, status: 'open' };
        });

        const { error: jobsErr } = await supabase.from('jobs').insert(jobsToInsert);
        if (jobsErr) {
          toast.error("Event copied, but jobs failed to transfer.");
          loadDashboardData();
          return;
        }
      }

      toast.success("Event and staff requirements duplicated!");
      loadDashboardData(); 

    } catch (error: any) {
      toast.error(error.message || "Something went wrong.");
    }
  }

  const handleCopyCode = () => {
    if (profile?.referral_code) {
      navigator.clipboard.writeText(profile.referral_code)
      toast.success('Invite code copied to clipboard!')
    }
  }

  const normalize = (s: string) => s?.toLowerCase().trim() || ''
  // Cancelled bookings (funding_status 'refunded') drop off the schedule
  const bookedJobs = myApps.filter(a => normalize(a.status) === 'approved' && normalize(a.payment_status) !== 'paid' && normalize(a.funding_status) !== 'refunded')
  const pendingJobs = myApps.filter(a => normalize(a.status) === 'pending')
  const pastJobs = myApps.filter(a => normalize(a.payment_status) === 'paid')
  const totalEarnings = pastJobs.reduce((sum, app) => sum + (app.jobs?.rate || 0), 0)

  if (loading) return <div className="min-h-screen flex items-center justify-center bg-gray-50"><div className="animate-spin h-8 w-8 border-4 border-secondary border-t-transparent rounded-full"></div></div>

  return (
    <div className="min-h-screen bg-gray-50 p-4 md:p-8 relative">
      <div className="max-w-6xl mx-auto">
        
        <div className="flex gap-6 border-b border-slate-200 mb-8">
          <button onClick={() => { setActiveTab('overview'); setUnreadCount(0); }} className={`pb-4 text-sm font-bold border-b-2 flex items-center gap-2 ${activeTab === 'overview' ? 'border-primary text-primary' : 'border-transparent text-slate-500'}`}>
            Overview {unreadCount > 0 && <span className="bg-red-600 text-white text-[10px] px-1.5 py-0.5 rounded-full animate-bounce">{unreadCount}</span>}
          </button>
          <button onClick={() => setActiveTab('reports')} className={`pb-4 text-sm font-bold border-b-2 ${activeTab === 'reports' ? 'border-primary text-primary' : 'border-transparent text-slate-500'}`}>Reports & Analytics</button>
        {/* NEW: Roster Link (Only visible to Organizers) */}
          {profile?.role?.toLowerCase() === 'organizer' && (
            <Link 
              href="/dashboard/roster" 
              className="pb-4 text-sm font-bold border-b-2 border-transparent text-slate-500 hover:text-primary transition-colors"
            >
              My Roster
            </Link>
          )}
        </div>

        {/* Get Paid tile: every contractor (Basic and Pro) needs payouts set up */}
        {(profile?.role?.toLowerCase()?.includes('contractor') || profile?.role?.toLowerCase()?.includes('worker')) && (
          <div className={`bg-white p-6 rounded-2xl shadow-sm border mb-8 ${isStripeConnected ? 'border-green-200' : 'border-gray-200'}`}>
            <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4">
              <div>
                <h3 className="text-lg font-bold">Get Paid</h3>
                {isStripeConnected ? (
                  <p className="text-sm font-medium text-green-700">✓ Payouts are set up. Manage your bank account and tax forms in Stripe.</p>
                ) : (
                  <p className="text-gray-500 text-sm">Connect your bank account to receive payments and tax forms.</p>
                )}
              </div>
              <StripeConnectButton isConnected={isStripeConnected} />
            </div>
          </div>
        )}

        {/* SINGLE CLEAN PROFILE HEADER */}
        <div className="bg-white p-6 rounded-2xl shadow-sm border border-gray-200 mb-8 flex flex-col md:flex-row justify-between items-center gap-4">
          
          <div className="flex items-center gap-4">
            <div className="h-16 w-16 bg-indigo-900 rounded-full overflow-hidden flex items-center justify-center text-white text-2xl font-bold border border-slate-200 relative">
              {profile?.avatar_url ? (
                <Image src={profile.avatar_url} alt="Profile" fill className="object-cover" />
              ) : (
                profile?.full_name?.charAt(0) || 'U'
              )}
            </div>
            <div>
              <div className="flex items-center gap-3 mb-1">
                <h1 className="text-2xl font-bold text-gray-900 italic">Stay FxD, {profile?.full_name?.split(' ')[0] || 'Member'}</h1>
                
                {/* 1. DYNAMIC TIER BADGE */}
                <span className={`text-[10px] font-black uppercase tracking-widest px-2 py-1 rounded-full shadow-sm ${
                  profile?.plan_tier === 'contractor' ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-primary' :
                  profile?.plan_tier === 'organizer' ? 'bg-emerald-700 text-white' :
                  'bg-slate-100 text-slate-600' // Basic fallback
                }`}>
                  {profile?.plan_tier === 'contractor' ? 'PRO MEMBER' : 
                   profile?.plan_tier === 'organizer' ? 'PRO HUB' : 
                   'BASIC PLAN'}
                </span>

              </div>
              
              <p className="text-sm text-gray-500 capitalize">
                {profile?.role} {profile?.location ? `• ${profile.location}` : '• Location not set'}
              </p>
            </div>
          </div>
          
          <div className="flex flex-col md:flex-row gap-3 w-full md:w-auto">
            
            {/* 2. DYNAMIC BUTTON GATING */}
            {['contractor', 'organizer', 'organizer_pro'].includes(profile?.plan_tier) ? (
              <button 
                onClick={handleManageSubscription}
                className="w-full md:w-auto text-center px-6 py-2 bg-indigo-50 text-indigo-700 rounded-lg font-bold hover:bg-indigo-100 transition-all border border-indigo-100"
              >
                Manage Billing
              </button>
            ) : (
              <Link 
                href="/pricing" 
                className="w-full md:w-auto text-center px-6 py-2 bg-gradient-to-r from-amber-500 to-orange-500 text-white rounded-lg font-bold hover:from-amber-600 hover:to-orange-600 transition-all shadow-sm"
              >
                Upgrade to Pro
              </Link>
            )}
            
            <Link href="/profile/edit" className="w-full md:w-auto text-center px-6 py-2 border border-gray-300 rounded-lg font-medium hover:bg-gray-50 transition-all text-slate-700">
              Edit Profile
            </Link>
            {(profile?.role?.toLowerCase() === 'contractor' || profile?.role?.toLowerCase() === 'worker') && (
              <Link href="/profile/settings" className="w-full md:w-auto text-center px-6 py-2 bg-slate-100 text-slate-700 rounded-lg font-bold hover:bg-slate-200 transition-all">
                Preferences
              </Link>
            )}
            
          </div>
        </div>

        {profile?.referral_code && (
          <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm mb-8 max-w-sm">
            <h3 className="text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">
              Your Invite Code
            </h3>
            <div className="flex items-center justify-between bg-slate-50 border border-slate-100 rounded-xl p-4">
              <span className="text-2xl font-black text-slate-800 tracking-widest">
                {profile.referral_code}
              </span>
              <button onClick={handleCopyCode} className="text-secondary-ink text-sm font-bold hover:text-teal-700 transition-colors">
                Copy
              </button>
            </div>
            <p className="text-xs text-slate-500 mt-4 leading-relaxed">
              Share this code with other event professionals to build your trusted network.
            </p>
          </div>
        )}

        {(profile?.role?.toLowerCase()?.includes('contractor') || profile?.role?.toLowerCase()?.includes('worker')) && (
          <div className="space-y-10 animate-in fade-in slide-in-from-bottom-4 duration-500">
             {activeTab === 'reports' ? (
                 <div className="bg-white p-8 rounded-2xl border border-slate-200 shadow-sm">
                   <h2 className="text-xl font-black text-slate-900 mb-6">Financial Report 2026</h2>
                   <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
                     <div className="p-6 bg-slate-50 rounded-xl border border-slate-100">
                        <p className="text-xs font-bold text-slate-500 uppercase">Gross Earnings</p>
                        <p className="text-3xl font-black text-green-600">${totalEarnings.toLocaleString()}</p>
                     </div>
                     <div className="p-6 bg-slate-50 rounded-xl border border-slate-100">
                        <p className="text-xs font-bold text-slate-500 uppercase">Jobs Completed</p>
                        <p className="text-3xl font-black text-slate-900">{pastJobs.length}</p>
                     </div>
                   </div>
                 </div>
             ) : (
                 <div className="space-y-10">
                    
                    <section>
                      <h2 className="text-xl font-black mb-4 flex items-center gap-2">🎟️ Job Invitations <span className="bg-slate-100 text-slate-600 text-xs px-2 py-1 rounded-full">{invites.length}</span></h2>
                      {invites.length === 0 ? (
                        <div className="p-8 border border-dashed border-slate-300 rounded-2xl text-center text-slate-500">
                          No active invitations found.
                        </div>
                      ) : (
                        <div className="bg-primary rounded-2xl p-6 text-white shadow-xl relative overflow-hidden">
                           <div className="relative z-10 grid gap-4 md:grid-cols-2">
                              {invites.map(invite => {
                                const eventTitle = invite.events?.title || invite.jobs?.events?.title || 'Event'
                                const jobTitle = invite.jobs?.title || 'Crew Member'
                                const organizerName = invite.events?.profiles?.full_name || invite.jobs?.events?.profiles?.full_name || 'Organizer'
                                const eventLocation = invite.events?.location || invite.jobs?.events?.location || 'TBD'
                                const eventDate = invite.events?.event_date || invite.jobs?.events?.event_date

                                return (
                                <div key={invite.id} className="bg-white/10 backdrop-blur-sm p-4 rounded-xl border border-white/20 flex justify-between items-center">
                                  <div>
                                    <h3 className="font-bold text-lg text-white">{eventTitle}</h3>
                                    {invite.jobs && <p className="text-slate-300 text-sm mb-1">Role: <span className="font-bold text-white">{jobTitle}</span></p>}
                                    <p className="text-xs text-secondary font-bold uppercase mb-1">Hosted by: {organizerName}</p>
                                    <p className="text-xs text-slate-300">📍 {eventLocation} 📅 {eventDate ? new Date(eventDate).toLocaleDateString() : 'Date TBD'}</p>
                                  </div>
                                  <div className="flex gap-2">
                                    <button onClick={() => handleDeclineInvite(invite.id)} className="px-3 py-2 text-xs font-bold text-white/70 hover:bg-white/10 rounded-lg">Decline</button>
                                    <button onClick={() => handleViewInvite(invite)} className="px-4 py-2 text-xs font-bold bg-secondary text-primary rounded-lg hover:bg-secondary-hover">View & Apply</button>
                                  </div>
                                </div>
                                )
                              })}
                           </div>
                        </div>
                      )}
                    </section>

                    <section>
                       <h2 className="text-xl font-black text-primary mb-4 flex items-center gap-2">📅 Upcoming Schedule <span className="bg-green-100 text-green-700 text-xs px-2 py-1 rounded-full">{bookedJobs.length}</span></h2>
                       {bookedJobs.length === 0 ? (
                         <div className="bg-white p-8 rounded-2xl border border-dashed border-slate-200 text-center"><p className="text-slate-500 mb-4">No confirmed gigs yet.</p><Link href="/jobs" className="inline-block bg-black text-white px-6 py-2 rounded-xl font-bold">Find Work</Link></div>
                       ) : (
                         <div className="grid gap-4 md:grid-cols-2">
                           {bookedJobs.map(app => (
                             <div key={app.id} className="bg-white p-6 rounded-2xl border border-l-4 border-l-green-500 shadow-sm">
                               <div className="flex justify-between items-start mb-2">
                                <span className="text-xs font-bold text-green-600 uppercase tracking-widest">Confirmed</span>
                                <span className="font-black text-lg text-slate-900">${app.jobs?.rate}</span>
                               </div>
                               <h3 className="font-bold text-xl text-primary">{app.jobs?.events?.title}</h3>
                               <p className="text-slate-500 text-sm font-bold mb-4">{app.jobs?.title}</p>
                               {normalize(app.funding_status) === 'funded' && (
                                 <p className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-lg px-3 py-2">
                                   💰 Payment secured: you&apos;ll be paid when the organizer releases it after the event
                                 </p>
                               )}
                               {normalize(app.funding_status) === 'funded' && (
                                 <SubmitHoursCard app={app} onChanged={loadDashboardData} />
                               )}
                               {['no_show_reported', 'disputed'].includes(normalize(app.funding_status)) && (
                                 <NoShowNotice app={app} onChanged={loadDashboardData} />
                               )}
                               <div className="mt-4 pt-4 border-t border-slate-100 flex justify-between items-center">
                                <Link href={`/jobs/${app.jobs?.id}`} className="text-secondary-ink font-bold text-sm hover:underline">View Details</Link>
                                <div className="flex gap-2">
                                  {(app.funded_expense_cents || 0) > 0 && (
                                    <button onClick={() => setExpenseApp(app)} className="text-xs font-bold text-emerald-700 bg-emerald-50 px-3 py-2 rounded-lg">🧾 Expenses</button>
                                  )}
                                  <button onClick={() => handleOpenChat(app.jobs.id, app.id, app.jobs.organizer_id, app.jobs.events?.title)} className="text-xs font-bold text-blue-600 bg-blue-50 px-3 py-2 rounded-lg">💬 Message Organizer</button>
                                </div>
                               </div>
                             </div>
                           ))}
                         </div>
                       )}
                    </section>
                    
                    <section>
                        <h2 className="text-xl font-black text-primary mb-4">✅ Job History</h2>
                        {pastJobs.length === 0 ? (
                            <div className="p-8 border border-dashed border-slate-300 rounded-2xl text-center text-slate-500">No completed jobs yet.</div>
                        ) : (
                            <div className="grid gap-4 md:grid-cols-2">
                                {pastJobs.map(app => {
                                    const paid = payoutsByApp[app.id]
                                    const payUsd = paid ? paid.net - paid.reimbursed : 0
                                    return (
                                    <div key={app.id} className="bg-slate-50 p-5 rounded-xl border border-slate-200">
                                        <div className="flex justify-between items-start mb-2">
                                            <span className="text-[10px] font-bold bg-green-200 text-green-800 px-2 py-1 rounded uppercase">Paid</span>
                                            {!paid && (
                                              // Paid before the payouts ledger existed: show the rate, as before
                                              <span className="font-bold text-slate-500">
                                                ${app.jobs?.rate}{app.jobs?.rate_type === 'hourly' ? '/hr' : ''}
                                              </span>
                                            )}
                                        </div>
                                        <h4 className="font-bold text-slate-900">{app.jobs?.title}</h4>
                                        <p className="text-xs text-slate-500 mb-3">{app.jobs?.events?.title}</p>
                                        {paid && (
                                          <dl className="text-sm mb-3 space-y-0.5">
                                            <div className="flex justify-between gap-2">
                                              <dt className="text-slate-500">Pay</dt>
                                              <dd className="font-bold text-slate-900">{formatUsd(payUsd)}</dd>
                                            </div>
                                            {paid.reimbursed > 0 && (
                                              <>
                                                <div className="flex justify-between gap-2">
                                                  <dt className="text-slate-500">Expenses reimbursed</dt>
                                                  <dd className="font-bold text-slate-900">+ {formatUsd(paid.reimbursed)}</dd>
                                                </div>
                                                <div className="flex justify-between gap-2 pt-1 mt-1 border-t border-slate-200">
                                                  <dt className="text-slate-500">Total received</dt>
                                                  <dd className="font-bold text-slate-900">{formatUsd(paid.net)}</dd>
                                                </div>
                                              </>
                                            )}
                                          </dl>
                                        )}
                                        
                                        {app.jobs?.reviews && app.jobs.reviews.length > 0 ? (
                                             <div className="text-xs font-bold text-yellow-600">⭐ You rated this organizer</div>
                                        ) : (
                                            <button onClick={() => openReviewModal(app.jobs)} className="w-full py-2 bg-white border border-slate-300 rounded-lg text-xs font-bold text-slate-700 hover:bg-slate-100">⭐ Rate Organizer</button>
                                        )}
                                    </div>
                                    )
                                })}
                            </div>
                        )}
                    </section>

                    <section>
                       <h2 className="text-xl font-black text-primary mb-4 flex items-center gap-2">⏳ Pending Applications <span className="bg-slate-100 text-slate-600 text-xs px-2 py-1 rounded-full">{pendingJobs.length}</span></h2>
                       {pendingJobs.length === 0 ? (
                           <div className="bg-white p-8 rounded-2xl border border-dashed border-slate-200 text-center"><p className="text-slate-500">No pending applications.</p></div>
                       ) : (
                         <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                          {pendingJobs.map(app => (
                            <div key={app.id} className="bg-white p-5 rounded-xl border border-slate-200">
                              <div className="flex justify-between mb-2">
                                <span className="text-[10px] font-bold bg-slate-100 text-slate-600 px-2 py-1 rounded uppercase">Under Review</span>
                                <span className="font-bold text-slate-700">${app.jobs?.rate}</span>
                              </div>
                              <h4 className="font-bold text-slate-900">{app.jobs?.title}</h4>
                              <p className="text-xs text-slate-500 mb-1">{app.jobs?.events?.title}</p>
                              <Link href={`/jobs/${app.jobs?.id}`} className="text-xs text-primary font-bold hover:underline">View Status &rarr;</Link>
                            </div>
                          ))}
                         </div>
                       )}
                    </section>
                 </div>
             )}
          </div>
        )}

        {/* ORGANIZER DASHBOARD */}
        {profile?.role?.toLowerCase() === 'organizer' && (
          <div className="space-y-8">
             {activeTab === 'reports' ? (
                <div className="space-y-6"><h2 className="text-xl font-black text-slate-900">Event Budget Analysis</h2>{events.map(event => (<div key={event.id} className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm"><div className="flex justify-between mb-4"><h3 className="font-bold text-lg">{event.title}</h3><span className={`text-xs font-bold px-2 py-1 rounded ${event.remaining_budget < 0 ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>{event.remaining_budget < 0 ? 'OVER BUDGET' : 'On Track'}</span></div><div className="h-4 w-full bg-slate-100 rounded-full overflow-hidden mb-2"><div className={`h-full ${event.remaining_budget < 0 ? 'bg-red-500' : 'bg-green-500'}`} style={{ width: `${Math.min((event.committed_spend / (event.budget || 1)) * 100, 100)}%` }}></div></div><div className="flex justify-between text-xs font-bold text-slate-500"><span>Spent: ${event.committed_spend}</span><span>Budget: ${event.budget}</span></div></div>))}</div>
             ) : (
                <div className="space-y-8">
                  <div className="flex justify-between items-end mb-8">
                    <div>
                      <h2 className="text-2xl font-bold text-gray-900">Event Manager</h2>
                      <p className="text-gray-500">Manage your events and hiring budget.</p>
                    </div>
                    <button onClick={handleCreateEventClick} className="bg-black text-white px-6 py-2 rounded-lg font-bold">{isCreating ? 'Cancel' : '+ Add Event'}</button>
                  </div>
                  
                  {isCreating && (<div className="bg-white p-6 rounded-xl shadow-lg border border-gray-200 mb-8"><h2 className="text-xl font-bold mb-4">Create New Event</h2><form onSubmit={handleCreateEvent} className="grid grid-cols-1 md:grid-cols-2 gap-4"><input aria-label="Event name" type="text" placeholder="Event Name" className="p-3 border rounded-lg" value={title} onChange={e => setTitle(e.target.value)} required /><input aria-label="Location" type="text" placeholder="Location" className="p-3 border rounded-lg" value={location} onChange={e => setLocation(e.target.value)} required /><div className="flex flex-col"><label htmlFor="db-event-date" className="text-xs font-bold text-slate-500 uppercase ml-1 mb-1">Event Date</label><input id="db-event-date" type="date" className="p-3 border rounded-lg" value={date} onChange={e => setDate(e.target.value)} required /></div><div className="flex flex-col"><label htmlFor="db-visibility" className="text-xs font-bold text-slate-500 uppercase ml-1 mb-1">Visibility</label><select id="db-visibility" value={visibility} onChange={(e) => setVisibility(e.target.value)} className="p-3 border rounded-lg bg-white font-bold"><option value="public">🌍 Public</option><option value="private">🔒 Private</option></select></div><input aria-label="Total labor budget" type="number" placeholder="Total Labor Budget" className="md:col-span-2 p-3 border rounded-lg" value={budget} onChange={e => setBudget(e.target.value)} required /><button type="submit" className="md:col-span-2 bg-secondary text-primary font-bold py-3 rounded-lg hover:bg-teal-600 transition-colors">Create Event & Start Staffing →</button></form></div>)}
                  
                  <div className="grid gap-6">
                    {events.map(event => (
                      <div key={event.id} className="bg-white p-6 rounded-xl shadow-sm border border-gray-100 group relative">
                        <Link href={`/dashboard/event/${event.id}`} className="block rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-4">
                          <div className="flex justify-between items-start">
                            <div>
                              <h3 className="text-xl font-bold text-gray-900 group-hover:text-primary transition-colors">{event.title} <span aria-hidden="true">&rarr;</span></h3>
                              <p className="text-sm text-gray-500 mt-1">📍 {event.location} 📅 {event.event_date ? new Date(event.event_date).toLocaleDateString() : 'No date set'}</p>
                            </div>
                            <div className="text-right">
                              <span className="text-xl font-bold text-green-700">${event.budget}</span>
                            </div>
                          </div>
                        </Link>
                        
                        <div className="absolute top-4 right-4 flex gap-2 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                          <button 
                            onClick={(e) => { e.stopPropagation(); handleDuplicateEvent(event.id); }} 
                            className="bg-slate-100 text-slate-600 hover:bg-secondary hover:text-primary text-xs font-bold px-3 py-1.5 rounded-lg transition-colors shadow-sm"
                          >
                            📋 Duplicate
                          </button>
                          
                          <button 
                            onClick={(e) => { e.stopPropagation(); handleDeleteEvent(event.id); }} 
                            className="bg-red-50 text-red-700 hover:bg-red-600 hover:text-white text-xs font-bold px-3 py-1.5 rounded-lg transition-colors shadow-sm"
                          >
                            ✕ Delete
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
             )}
          </div>
        )}

      </div>

      {reviewModalOpen && (
        <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4 backdrop-blur-sm"><div ref={reviewDialogRef} role="dialog" aria-modal="true" aria-labelledby="dash-review-title" tabIndex={-1} className="outline-none bg-white rounded-2xl shadow-2xl p-8 max-w-md w-full"><h3 id="dash-review-title" className="text-2xl font-black text-primary mb-2">Rate Organizer</h3><div className="flex justify-center gap-2 mb-6">{[1, 2, 3, 4, 5].map((star) => (<button key={star} type="button" aria-label={`Rate ${star} out of 5`} aria-pressed={rating === star} onClick={() => setRating(star)} className={`text-4xl ${rating >= star ? 'text-yellow-400' : 'text-slate-200'}`}><span aria-hidden="true">★</span></button>))}</div><textarea aria-label="Review comment" value={comment} onChange={(e) => setComment(e.target.value)} className="w-full p-4 bg-slate-50 border rounded-xl h-32 mb-6" /><div className="flex gap-4"><button onClick={() => setReviewModalOpen(false)} className="flex-1 py-3 text-slate-500 font-bold">Cancel</button><button onClick={submitReview} className="flex-1 py-3 bg-secondary text-primary font-bold rounded-xl shadow-lg">Submit Review</button></div></div></div>
      )}
      {showTerms && profile && (<TermsModal userId={profile.id} onClose={() => setShowTerms(false)} onAccept={() => { setProfile({ ...profile, accepted_tos_at: new Date().toISOString() }); setShowTerms(false); setIsCreating(true); }} />)}
      {activeChat && (<ChatWindow conversationId={activeChat.id} currentUserId={profile?.id} otherUserName={activeChat.name} onClose={() => setActiveChat(null)} />)}
      {expenseApp && profile?.id && (<ExpenseModal application={expenseApp} currentUserId={profile.id} onClose={() => setExpenseApp(null)} />)}
    </div>
  )
}

const formatUsd = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export default function UniversalDashboard() {
  return (
    <Suspense fallback={<div className="p-12 text-center text-slate-500">Loading Dashboard...</div>}>
      <DashboardContent />
    </Suspense>
  )
}