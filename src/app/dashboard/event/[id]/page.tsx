'use client'

import { useState, useEffect } from 'react'
import { createClient } from '@/src/utils/supabase/client'
import { useParams, useRouter, useSearchParams, usePathname } from 'next/navigation'
import Link from 'next/link'
import toast from 'react-hot-toast'
import { notify } from '@/src/utils/notifications'
import InviteTalentModal from '@/src/components/InviteTalentModal' 
import ChatWindow from '@/src/components/ChatWindow' 
import ReleasePayoutButton from '@/src/components/ReleasePayoutButton'
import CancelRoleButton from '@/src/components/CancelRoleButton'
import ReportHoursProblem from '@/src/components/ReportHoursProblem'
import { cancelReasonLabel } from '@/src/config/cancellation'
import LogHoursModal from '@/src/components/LogHoursModal'
import CompletedJobsBadge from '@/src/components/CompletedJobsBadge'
import ProBadge from '@/src/components/ProBadge'
import BulkMessageModal from '@/src/components/BulkMessageModal'
import { platformFeeRate, feePercentLabel } from '@/src/config/platformFees'
import { isContractorPro, isOrganizerHub, BASIC_ROLES_PER_EVENT } from '@/src/config/subscriptions'
import { EXPENSE_CATEGORIES, MAX_EXPENSE_ALLOWANCE_USD, defaultExpenseCapUsd, expenseFunding } from '@/src/config/expenses'
import ExpenseReviewList from '@/src/components/ExpenseReviewList'
import { useDialog } from '@/src/utils/useDialog'

// Payment still held by FxD (funded, or a no-show report/dispute in progress)
const HELD_STATES = ['funded', 'no_show_reported', 'disputed', 'settling']
const CLOSED_OR_HELD = [...HELD_STATES, 'refunded']
const isHeld = (a: any) => HELD_STATES.includes(a.funding_status) && a.payment_status !== 'paid'
const fmtDeadline = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })

const ROLE_CATEGORIES = {
  "Operations": ["General Event Support", "Site Lead", "Site Manager", "Finish Line Lead", "Start Line Lead", "Course Lead", "Vendor Manager", "Project Manager", "Equipment Operator", "Forklift Operator", "Truck Driver (nonCDL)", "Truck Driver (CDL)", "Electrician/Power", "Volunteer Coordinator", "Expo Lead", "Expo Support", "Warehouse Coordinator"],
  "Technology": ["Timer (Mylaps)", "Timer (Chronotrack)", "Timer (Race Result)", "Registration Support (Run Signup)", "Registration Support (Race Roster)", "Registration Support (Haku)", "Sound/Audio"],
  "Marketing/PR/Communications": ["Race Announcer", "Public Relations", "Communications Lead", "Marketing Support", "Content Creator", "Social Media Influencer Coordinator", "Social Media Influencer", "Photographer - Content", "Photographer - Individual Runner", "Community Outreach"]
}

export default function EventManagerPage() {
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [event, setEvent] = useState<any>(null)
  const [jobs, setJobs] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  
  const safeFormatDate = (dateStr: string) => {
    if (!dateStr) return 'TBD'
    return new Date(dateStr).toLocaleDateString('en-US', { timeZone: 'UTC' })
  }
  
  const [userTier, setUserTier] = useState<string>('basic')
   
  const [isEditingEvent, setIsEditingEvent] = useState(false)
  const [eventFormData, setEventFormData] = useState({
    title: '', location: '', event_date: '', budget: '', 
    description: '', website: '', poc_name: '', poc_phone: '', visibility: 'public'
  })
   
  const [inviteModalData, setInviteModalData] = useState<{ open: boolean, jobId?: string, jobTitle?: string }>({ open: false })
  const [showJobForm, setShowJobForm] = useState(false)
  const [editingJobId, setEditingJobId] = useState<string | null>(null)

  const [selectedRole, setSelectedRole] = useState('')
  const [rate, setRate] = useState('')
  const [rateType, setRateType] = useState('flat')
  const [estimatedHours, setEstimatedHours] = useState('') 
  const [jobDescription, setJobDescription] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [expenseAllowance, setExpenseAllowance] = useState('')
  const [expenseCategories, setExpenseCategories] = useState<string[]>([])
  const [expenseNotes, setExpenseNotes] = useState('')
  const [expenseCapReason, setExpenseCapReason] = useState('')
  const [capRequestsByJob, setCapRequestsByJob] = useState<Record<string, any[]>>({})
  const [expensesByApp, setExpensesByApp] = useState<Record<string, any[]>>({})

  const [reviewModalOpen, setReviewModalOpen] = useState(false)

  const reviewDialogRef = useDialog(() => setReviewModalOpen(false), reviewModalOpen)
  const [reviewTarget, setReviewTarget] = useState<any>(null) 
  const [rating, setRating] = useState(5)
  const [comment, setComment] = useState('')

  const [activeChat, setActiveChat] = useState<{ id: string, name: string } | null>(null)
  const [loggingHoursApp, setLoggingHoursApp] = useState<any>(null)
  const [finishingId, setFinishingId] = useState<string | null>(null)
  const finishNoShowRefund = async (applicationId: string) => {
    if (!confirm('The dispute window has closed. Refund the full payment to your card now?')) return
    setFinishingId(applicationId)
    try {
      const res = await fetch('/api/applications/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId, action: 'finish' }),
      })
      const data = await res.json()
      if (!res.ok || !data.success) throw new Error(data.error || 'Could not finish the refund')
      toast.success(data.refundOk === false ? 'Cancelled. The refund needs a manual step; FxD has been alerted.' : 'Refund sent to your card.')
      loadEventData()
    } catch (err: any) {
      toast.error(err.message)
    } finally {
      setFinishingId(null)
    }
  }
  const [isFunding, setIsFunding] = useState<string | null>(null) // Tracks which app is currently funding to disable double-clicks
  const [showBulkMessage, setShowBulkMessage] = useState(false)
  
  const supabase = createClient()
  const params = useParams()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  const router = useRouter()
  const eventId = params?.id as string

  useEffect(() => {
    loadEventData()
    
    // FIX: Stripe Webhook Race Condition Polling
    const fundedParam = searchParams.get('funded')
    const cleanPath = pathname || `/dashboard/event/${eventId}`

    if (fundedParam === 'true') {
      const toastId = toast.loading('Verifying payment...')

      // Poll the specific application that was just funded (stored before the Stripe redirect).
      // Previously this matched ANY funded app on the event, so it "succeeded" instantly once one existed.
      let pendingAppId: string | null = null
      try { pendingAppId = sessionStorage.getItem('pendingFundAppId') } catch {}

      let attempts = 0
      const pollInterval = setInterval(async () => {
        attempts++
        let isFunded = false
        if (pendingAppId) {
          const { data } = await supabase.from('applications').select('funding_status').eq('id', pendingAppId).maybeSingle()
          isFunded = data?.funding_status === 'funded'
        }

        if (isFunded || attempts > 5) {
          clearInterval(pollInterval)
          try { sessionStorage.removeItem('pendingFundAppId') } catch {}
          if (isFunded) {
            toast.success('Payment received! Stripe is holding it until you release it.', { id: toastId, duration: 5000 })
          } else {
            toast('Payment is still processing. Refresh in a moment to see the updated status.', { id: toastId, icon: '⏳', duration: 6000 })
          }
          loadEventData()
          router.replace(cleanPath) // Strip URL params
        }
      }, 2000)

      return () => clearInterval(pollInterval)

    } else if (searchParams.get('overtime') === 'paid') {
      toast.success('Extra hours paid. Click Release Pay to finish paying your contractor.', { duration: 8000 })
      router.replace(cleanPath)
    } else if (fundedParam === 'cancelled') {
      try { sessionStorage.removeItem('pendingFundAppId') } catch {}
      toast.error('Checkout was cancelled.')
      router.replace(cleanPath)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventId])

 async function loadEventData() {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) {
        router.push('/login')
        return
      }
      setCurrentUserId(user.id)

      const { data: profile } = await supabase.from('profiles').select('plan_tier').eq('id', user.id).single()
      if (profile) setUserTier(profile.plan_tier || 'basic')

      const { data: eventData, error: eventError } = await supabase
        .from('events')
        .select('*')
        .eq('id', eventId)
        .single()

      if (eventError || !eventData) throw new Error('Event not found')

      // FIX: Strict Ownership Check
      if (eventData.organizer_id !== user.id) {
        toast.error('Unauthorized access.')
        router.push('/dashboard')
        return
      }

      setEvent(eventData)
      setEventFormData({
        title: eventData.title || '', location: eventData.location || '', event_date: eventData.event_date || '',
        budget: eventData.budget?.toString() || '', description: eventData.description || '', website: eventData.website || '',
        poc_name: eventData.poc_name || '', poc_phone: eventData.poc_phone || '', visibility: eventData.visibility || 'public'
      })

      // FIX: Added payouts_enabled to query
      const { data: jobsData, error: jobsError } = await supabase
        .from('jobs')
        .select(`
          *,
          applications (
            id, status, applicant_id, payment_status, payment_method, funding_status, actual_hours, funded_expense_cents,
            funded_labor_cents, cancel_reason, dispute_deadline, disputed_at, refunded_cents, late_cancel_cents, cancel_resolution,
            submitted_hours, hours_note, hours_submitted_at, auto_release_at, hours_flagged_at, hours_flag_note,
            profiles ( full_name, avatar_url, role, payouts_enabled, completed_jobs, plan_tier )
          ),
          reviews (id, reviewee_id, rating)
        `)
        .eq('event_id', eventId)
        .order('created_at', { ascending: false })

      if (jobsError) throw new Error(jobsError.message)

      // Contractor Pro benefit: their applications are listed first (stable sort keeps the rest in order)
      const sortedJobs = (jobsData || []).map((job: any) => ({
        ...job,
        applications: [...(job.applications || [])].sort((a: any, b: any) =>
          Number(isContractorPro(b.profiles?.plan_tier)) - Number(isContractorPro(a.profiles?.plan_tier))),
      }))
      setJobs(sortedJobs)

      // Expense claims on this event's roles (organizers can read the ones addressed to them)
      const jobIds = sortedJobs.map((j: any) => j.id)
      const grouped: Record<string, any[]> = {}
      if (jobIds.length > 0) {
        const { data: expenseRows } = await supabase
          .from('expenses')
          .select('*')
          .in('job_id', jobIds)
          .neq('status', 'draft') // drafts stay private until the contractor submits them (RLS hides them too)
          .order('created_at', { ascending: true })
        for (const e of expenseRows || []) (grouped[e.application_id] ||= []).push(e)
      }
      setExpensesByApp(grouped)

      // Expense cap increase requests for these roles (pending / approved / denied)
      const capGrouped: Record<string, any[]> = {}
      if (jobIds.length > 0) {
        const { data: capRows } = await supabase
          .from('expense_cap_requests')
          .select('id, job_id, requested_allowance, status, admin_note, created_at')
          .in('job_id', jobIds)
          .order('created_at', { ascending: false })
        for (const r of capRows || []) (capGrouped[r.job_id] ||= []).push(r)
      }
      setCapRequestsByJob(capGrouped)
    } catch (err: any) {
      toast.error(err.message || 'Failed to load event data')
    } finally {
      setLoading(false)
    }
  }

  const handleOpenChat = async (jobId: string, applicationId: string, workerId: string, workerName: string) => {
    if (!currentUserId) return

    const { data: existingChat } = await supabase.from('conversations').select('id').eq('application_id', applicationId).maybeSingle()

    if (existingChat) {
      setActiveChat({ id: existingChat.id, name: workerName })
    } else {
      const { data: newChat, error } = await supabase
        .from('conversations')
        .insert({ job_id: jobId, application_id: applicationId, organizer_id: currentUserId, worker_id: workerId })
        .select().single()

      if (error) {
         if (error.code === '23505') {
           const { data: retryChat } = await supabase.from('conversations').select('id').eq('application_id', applicationId).single()
           if (retryChat) setActiveChat({ id: retryChat.id, name: workerName })
         } else toast.error('Failed to start chat')
      } else {
        setActiveChat({ id: newChat.id, name: workerName })
      }
    }
  }

  const handleEventChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    setEventFormData({ ...eventFormData, [e.target.name]: e.target.value })
  }

  const handleUpdateEvent = async (e: React.FormEvent) => {
    e.preventDefault()
    const budget = parseFloat(eventFormData.budget)
    if (!Number.isFinite(budget) || budget < 0) return toast.error('Please enter a valid budget')
    if (!eventFormData.title.trim()) return toast.error('Title is required')

    const { error } = await supabase.from('events').update({
        title: eventFormData.title, location: eventFormData.location, event_date: eventFormData.event_date,
        budget, description: eventFormData.description, website: eventFormData.website,
        poc_name: eventFormData.poc_name, poc_phone: eventFormData.poc_phone, visibility: eventFormData.visibility
      }).eq('id', eventId)

    if (error) toast.error("Failed to update event")
    else { toast.success("Event updated!"); setIsEditingEvent(false); loadEventData() }
  }

  const handleHireAndFund = async (appId: string) => {
    setIsFunding(appId)
    const toastId = toast.loading('Redirecting to Stripe checkout...')
    try {
      const res = await fetch('/api/stripe/fund-job', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ applicationId: appId })
      })

      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to start funding session')

      if (data.url) {
        try { sessionStorage.setItem('pendingFundAppId', appId) } catch {}
        window.location.href = data.url
      } else {
        toast.error('Could not start checkout. Please try again.', { id: toastId })
        setIsFunding(null)
      }
    } catch (err: any) {
      toast.error(err.message, { id: toastId })
      setIsFunding(null)
    }
  }

  const handleEditClick = (job: any) => {
    setEditingJobId(job.id); setSelectedRole(job.title); setRate(job.rate.toString());
    setJobDescription(job.description || ''); setStartDate(job.start_date || ''); setEndDate(job.end_date || '');
    setRateType(job.rate_type || 'flat'); setEstimatedHours(job.estimated_hours ? job.estimated_hours.toString() : '');
    setExpenseAllowance(Number(job.expense_allowance) > 0 ? String(job.expense_allowance) : '');
    setExpenseCategories(job.expense_categories || []); setExpenseNotes(job.expense_notes || ''); setExpenseCapReason('');
    setShowJobForm(true); window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const resetForm = () => {
    setEditingJobId(null); setSelectedRole(''); setRate(''); setJobDescription('');
    setStartDate(''); setEndDate(''); setRateType('flat'); setEstimatedHours('');
    setExpenseAllowance(''); setExpenseCategories([]); setExpenseNotes(''); setExpenseCapReason(''); setShowJobForm(false)
  }

  const handleSaveJob = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedRole) return toast.error('Please select a role')
    
    // Validation (NaN-safe: parseFloat('') is NaN, and NaN <= 0 is false)
    const rateNum = parseFloat(rate)
    const hoursNum = parseFloat(estimatedHours)
    if (endDate < startDate) return toast.error('End date cannot be before start date')
    if (!Number.isFinite(rateNum) || rateNum <= 0) return toast.error('Rate must be greater than 0')
    if (rateType === 'hourly' && (!Number.isFinite(hoursNum) || hoursNum <= 0)) return toast.error('Please enter valid estimated hours')
    const allowanceNum = expenseAllowance.trim() === '' ? 0 : parseFloat(expenseAllowance)
    if (!Number.isFinite(allowanceNum) || allowanceNum < 0 || allowanceNum > MAX_EXPENSE_ALLOWANCE_USD) {
      return toast.error(`Expense allowance must be between $0 and $${MAX_EXPENSE_ALLOWANCE_USD.toLocaleString()}`)
    }
    // Over the role's cap: save at the cap and ask FxD to approve the rest
    const allowanceCap = formAllowanceCap(rateNum, hoursNum)
    const overCap = allowanceNum > allowanceCap
    if (overCap && expenseCapReason.trim().length < 10) {
      return toast.error(`Over the $${allowanceCap.toFixed(2)} limit: tell FxD what the expenses are for, or lower the allowance.`)
    }
    const savedAllowance = overCap ? allowanceCap : allowanceNum

    // Block pay changes once the role is paid for: the payout is calculated from the job's current rate,
    // so editing it would release a different amount than was charged.
    if (editingJobId) {
      const existing = jobs.find(j => j.id === editingJobId)
      const hasHeldPayment = existing?.applications?.some(isHeld)
      const payChanged = existing && (
        existing.rate !== rateNum ||
        (existing.rate_type || 'flat') !== rateType ||
        (rateType === 'hourly' && existing.estimated_hours !== hoursNum)
      )
      if (hasHeldPayment && payChanged) return toast.error('Pay terms are locked while a payment is held for this role.')
    }

   if (!editingJobId && !isOrganizerHub(userTier)) {
      const limitToastId = toast.loading('Checking event limits...')
      const { count, error: countError } = await supabase.from('jobs').select('*', { count: 'exact', head: true }).eq('event_id', eventId)

      if (countError) { toast.dismiss(limitToastId); return toast.error('Could not verify event limits.') }
      if (count !== null && count >= BASIC_ROLES_PER_EVENT) {
        toast.dismiss(limitToastId); toast.error(`Basic plan is limited to ${BASIC_ROLES_PER_EVENT} roles per event. Upgrade to Organizer Hub to add more.`)
        return router.push('/pricing')
      }
      toast.dismiss(limitToastId)
    }

    const jobFields = {
      title: selectedRole, rate: rateNum, description: jobDescription, start_date: startDate, end_date: endDate,
      rate_type: rateType, estimated_hours: rateType === 'hourly' ? hoursNum : 0,
      // Changing the allowance only affects hires paid for after the change (funded amounts are stored)
      expense_allowance: savedAllowance,
      expense_categories: allowanceNum > 0 ? expenseCategories : [],
      expense_notes: allowanceNum > 0 ? (expenseNotes.trim() || null) : null,
    }

    // On edit, don't overwrite status/ownership (previously every edit reset status to 'open')
    const { data: saved, error } = editingJobId
      ? await supabase.from('jobs').update(jobFields).eq('id', editingJobId).select('id').single()
      : await supabase.from('jobs').insert({ ...jobFields, event_id: eventId, organizer_id: currentUserId, status: 'open' }).select('id').single()

    if (error) {
      toast.error(error.message?.includes('EXPENSE_ALLOWANCE_CAP')
        ? 'That expense allowance is over this role’s limit. Lower it, or ask FxD to approve more.'
        : error.message)
      return
    }

    if (overCap && saved?.id) {
      const res = await fetch('/api/expenses/cap-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: saved.id, requestedAllowance: allowanceNum, reason: expenseCapReason }),
      })
      const body = await res.json().catch(() => ({}))
      if (res.ok) {
        toast.success(`Saved with a $${allowanceCap.toFixed(2)} allowance. FxD will review your request for $${allowanceNum.toFixed(2)}.`, { duration: 6000 })
      } else {
        toast.error(`Role saved with a $${allowanceCap.toFixed(2)} allowance, but the request didn’t send: ${body.error || 'try again'}`)
      }
    } else {
      toast.success(editingJobId ? 'Job Updated!' : 'Job Added!')
    }
    resetForm(); loadEventData()
  }

  // Highest allowance this role can have right now: standard cap, or what FxD approved for it
  const formAllowanceCap = (rateNum: number, hoursNum: number) => {
    const labor = rateType === 'hourly' ? rateNum * (Number.isFinite(hoursNum) ? hoursNum : 0) : rateNum
    const approved = editingJobId
      ? Math.max(0, ...(capRequestsByJob[editingJobId] || []).filter(r => r.status === 'approved').map(r => Number(r.requested_allowance)))
      : 0
    return Math.max(defaultExpenseCapUsd(Number.isFinite(labor) ? labor : 0), approved)
  }

  const handleAppStatus = async (appId: string, newStatus: string) => {
    const { error } = await supabase.from('applications').update({ status: newStatus }).eq('id', appId)
    if (!error) { toast.success(`Applicant ${newStatus}`); loadEventData() } 
    else toast.error('Update failed')
  }

  const handleDeleteJob = async (jobId: string) => {
    // FIX: Block deletion while a payment is held
    const job = jobs.find(j => j.id === jobId)
    const hasFundedApps = job?.applications?.some(isHeld)
    if (hasFundedApps) return toast.error('Release pay or use Cancel & refund before deleting this role.')

    if (!confirm('Are you sure you want to delete this job?')) return
    const { error } = await supabase.from('jobs').delete().eq('id', jobId)
    if (!error) { toast.success('Job removed'); loadEventData() }
    else toast.error(error.message)
  }

  const openReviewModal = (app: any, job: any) => {
    setReviewTarget({ appId: app.id, userId: app.applicant_id, name: app.profiles?.full_name, jobId: job.id })
    setRating(5); setComment(''); setReviewModalOpen(true)
  }

  const submitReview = async () => {
    if (!currentUserId) return
    const { error } = await supabase.from('reviews').insert({ reviewer_id: currentUserId, reviewee_id: reviewTarget.userId, job_id: reviewTarget.jobId, rating, comment })
    if (error) toast.error(error.message)
    else {
      toast.success('Review Submitted!')
      notify({ kind: 'review', jobId: reviewTarget.jobId, revieweeId: reviewTarget.userId })
      setReviewModalOpen(false); loadEventData()
    }
  }

  if (loading) return <div className="p-20 text-center font-bold text-slate-500">Loading Event...</div>
  if (!event) return null // Caught by error handler

  const totalBudget = event.budget || 0
  const allocatedBudget = jobs.reduce((sum, job) => sum + (job.rate_type === 'hourly' ? (job.rate * (job.estimated_hours || 0)) : job.rate), 0)
  const remainingBudget = totalBudget - allocatedBudget
  const percentUsed = Math.min((allocatedBudget / (totalBudget || 1)) * 100, 100)

  return (
    <div className="min-h-screen bg-slate-50 py-12 px-4">
      <div className="max-w-6xl mx-auto">
        <Link href="/dashboard" className="inline-flex items-center text-sm font-bold text-slate-500 hover:text-primary mb-8 transition-colors">
          ← Back to Dashboard
        </Link>

        {/* EVENT SUMMARY */}
        <div className="bg-white rounded-3xl p-8 border border-slate-200 shadow-sm mb-8">
          {!isEditingEvent ? (
            <div className="flex flex-col md:flex-row justify-between gap-8">
              <div className="flex-1">
                <div className="flex items-center justify-between mb-3">
                  <span className="inline-block px-3 py-1 bg-teal-50 text-secondary-ink text-xs font-bold uppercase tracking-widest rounded-full">Event Container</span>
                  <button onClick={() => setIsEditingEvent(true)} className="text-slate-500 hover:text-primary text-xs font-bold uppercase tracking-wider flex items-center gap-1">✎ Edit Details</button>
                </div>
                <h1 className="text-4xl font-black text-primary mb-2">{event.title}</h1>
                <p className="text-lg text-slate-600 mb-4">{event.description}</p>
                <div className="flex flex-wrap gap-4 text-sm font-bold text-slate-500 items-center">
                  <span>📍 {event.location}</span>
                  <span>📅 {safeFormatDate(event.event_date)}</span>
                  {event.visibility === 'private' && <span className="bg-purple-100 text-purple-700 px-2 py-1 rounded-lg text-xs uppercase tracking-wider">🔒 Private Event</span>}
                </div>
              </div>
              <div className="w-full md:w-80 bg-slate-50 p-6 rounded-2xl border border-slate-200">
                <div className="flex justify-between items-start mb-4">
                    <div>
                      <p className="text-xs font-bold text-slate-500 uppercase tracking-widest mb-1">Labor Budget</p>
                      <p className="text-3xl font-black text-slate-900">${totalBudget.toLocaleString()}</p>
                    </div>
                    <button onClick={() => setInviteModalData({ open: true })} className="bg-black text-white px-3 py-2 rounded-lg text-xs font-bold hover:bg-slate-800 flex items-center gap-2 shadow-md">✉️ Invite</button>
                </div>
                <div className="space-y-3">
                  <div className="flex justify-between text-xs font-bold text-slate-500"><span>Allocated</span><span>${allocatedBudget.toLocaleString()}</span></div>
                  <div className="h-3 w-full bg-white rounded-full overflow-hidden border border-slate-200">
                    <div className={`h-full transition-all duration-500 ${remainingBudget < 0 ? 'bg-red-500' : 'bg-secondary'}`} style={{ width: `${percentUsed}%` }} />
                  </div>
                  <div className={`flex justify-between text-xs font-bold ${remainingBudget < 0 ? 'text-red-600' : 'text-green-600'}`}><span>Remaining</span><span>${remainingBudget.toLocaleString()}</span></div>
                </div>
              </div>
            </div>
          ) : (
            <form onSubmit={handleUpdateEvent} className="space-y-6 animate-in fade-in">
              <div className="flex justify-between items-center border-b border-slate-100 pb-4 mb-4">
                <h2 className="text-xl font-black text-slate-900">Edit Event</h2>
                <button type="button" onClick={() => setIsEditingEvent(false)} className="text-sm font-bold text-slate-500">Cancel</button>
              </div>
              
              <div className="grid md:grid-cols-2 gap-6 mb-6">
                <div>
                  <label htmlFor="ev-title" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Title</label>
                  <input id="ev-title" name="title" value={eventFormData.title} onChange={handleEventChange} className="w-full p-3 border rounded-xl font-bold" />
                </div>
                <div>
                  <label htmlFor="ev-location" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Location</label>
                  <input id="ev-location" name="location" value={eventFormData.location} onChange={handleEventChange} className="w-full p-3 border rounded-xl" />
                </div>
                <div>
                  <label htmlFor="ev-date" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Date</label>
                  <input id="ev-date" type="date" name="event_date" value={eventFormData.event_date} onChange={handleEventChange} className="w-full p-3 border rounded-xl" />
                </div>
                <div>
                  <label htmlFor="ev-budget" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Budget ($)</label>
                  <input id="ev-budget" type="number" name="budget" value={eventFormData.budget} onChange={handleEventChange} className="w-full p-3 border rounded-xl" />
                </div>
              </div>

              {/* FIX: Missing Edit Fields Added */}
              <div className="space-y-6 mb-6">
                <div>
                  <label htmlFor="ev-description" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Description</label>
                  <textarea id="ev-description" name="description" value={eventFormData.description} onChange={handleEventChange} className="w-full p-3 border rounded-xl h-24" />
                </div>
                <div>
                  <label htmlFor="ev-official-website" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Official Website</label>
                  <input id="ev-official-website" type="url" name="website" value={eventFormData.website} onChange={handleEventChange} className="w-full p-3 border rounded-xl" />
                </div>
                <div className="grid md:grid-cols-2 gap-6">
                  <div>
                    <label htmlFor="ev-point-of-contact" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Point of Contact Name</label>
                    <input id="ev-point-of-contact" name="poc_name" value={eventFormData.poc_name} onChange={handleEventChange} className="w-full p-3 border rounded-xl" />
                  </div>
                  <div>
                    <label htmlFor="ev-point-of-contact-2" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Point of Contact Phone</label>
                    <input id="ev-point-of-contact-2" name="poc_phone" value={eventFormData.poc_phone} onChange={handleEventChange} className="w-full p-3 border rounded-xl" />
                  </div>
                </div>
                <div>
                  <label htmlFor="ev-visibility" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Visibility</label>
                  <select id="ev-visibility" name="visibility" value={eventFormData.visibility} onChange={handleEventChange} className="w-full p-3 border rounded-xl">
                    <option value="public">Public (Visible on Job Board)</option>
                    <option value="private">Private (Invite Only)</option>
                  </select>
                </div>
              </div>

              <button type="submit" className="w-full bg-black text-white font-bold py-4 rounded-xl">Save Changes</button>
            </form>
          )}
        </div>

        {/* STAFFING SECTION */}
        <div className="flex justify-between items-end mb-6">
          <h2 className="text-2xl font-black text-primary">Staffing & Applicants</h2>
          <div className="flex flex-wrap justify-end gap-3">
            {jobs.some(j => (j.applications?.length ?? 0) > 0) && (
              <button onClick={() => setShowBulkMessage(true)} className="bg-white border border-slate-200 text-primary px-5 py-3 rounded-xl font-bold shadow-sm hover:bg-slate-50">
                📣 Message team{!isOrganizerHub(userTier) && ' 🔒'}
              </button>
            )}
            <button onClick={() => showJobForm ? resetForm() : setShowJobForm(true)} className="bg-black text-white px-6 py-3 rounded-xl font-bold shadow-lg">
              {showJobForm ? 'Cancel' : '+ Add Role'}
            </button>
          </div>
        </div>

        {showJobForm && (
          <div className="bg-white p-8 rounded-2xl border mb-8 shadow-lg animate-in fade-in slide-in-from-top-4">
            <h3 className="text-lg font-bold mb-4">{editingJobId ? 'Edit Role' : 'Create New Role'}</h3>
            <form onSubmit={handleSaveJob} className="space-y-6">
              <select aria-label="Role" value={selectedRole} onChange={(e) => setSelectedRole(e.target.value)} className="w-full p-3 bg-slate-50 border rounded-xl" required>
                <option value="">Select a Role...</option>
                {Object.entries(ROLE_CATEGORIES).map(([cat, roles]) => (
                  <optgroup key={cat} label={cat}>{roles.map(r => <option key={r} value={r}>{r}</option>)}</optgroup>
                ))}
              </select>
              
              <textarea aria-label="Job description and requirements" value={jobDescription} onChange={(e) => setJobDescription(e.target.value)} placeholder="Job Description & Requirements" className="w-full p-3 bg-slate-50 border rounded-xl h-24" />

              <div className="grid grid-cols-2 gap-4">
                <div className="flex flex-col">
                    <label htmlFor="ev-start-date" className="text-xs font-bold text-slate-500 uppercase mb-1">Start Date</label>
                    <input id="ev-start-date" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="p-3 bg-slate-50 border rounded-xl" required />
                </div>
                <div className="flex flex-col">
                    <label htmlFor="ev-end-date" className="text-xs font-bold text-slate-500 uppercase mb-1">End Date</label>
                    <input id="ev-end-date" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="p-3 bg-slate-50 border rounded-xl" required />
                </div>
              </div>

              <div className="flex gap-4 items-end">
                <div className="w-1/3">
                    <label htmlFor="ev-pay-type" className="text-xs font-bold text-slate-500 uppercase mb-1">Pay Type</label>
                    <select id="ev-pay-type" value={rateType} onChange={(e) => setRateType(e.target.value)} className="w-full p-3 border rounded-xl">
                      <option value="flat">Flat Rate</option>
                      <option value="hourly">Hourly</option>
                    </select>
                </div>
                <div className="w-1/3">
                    <label htmlFor="ev-rate" className="text-xs font-bold text-slate-500 uppercase mb-1">Rate ($)</label>
                    <input id="ev-rate" type="number" value={rate} onChange={(e) => setRate(e.target.value)} placeholder="0.00" className="w-full p-3 border rounded-xl" required />
                </div>
                {rateType === 'hourly' && (
                    <div className="w-1/3 animate-in fade-in">
                        <label htmlFor="ev-est-hours" className="text-xs font-bold text-slate-500 uppercase mb-1">Est. Hours</label>
                        <input id="ev-est-hours" type="number" value={estimatedHours} onChange={(e) => setEstimatedHours(e.target.value)} placeholder="8" className="w-full p-3 border rounded-xl" required />
                    </div>
                )}
              </div>

              <div className="p-4 bg-slate-50 border rounded-xl space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                  <div className="sm:w-1/3">
                    <label htmlFor="ev-expense-allowance-optional" className="text-xs font-bold text-slate-500 uppercase mb-1 block">Expense allowance ($, optional)</label>
                    <input id="ev-expense-allowance-optional" type="number" min={0} max={MAX_EXPENSE_ALLOWANCE_USD} step="0.01" value={expenseAllowance}
                      onChange={(e) => setExpenseAllowance(e.target.value)} placeholder="0" className="w-full p-3 border rounded-xl bg-white" />
                  </div>
                  <p className="text-xs text-slate-500 sm:flex-1">
                    Reimburse costs like parking or mileage. The allowance is charged with the labor when you hire, with no platform fee.
                    You approve each expense, and anything unused is refunded when you release pay.
                    {' '}<span className="font-bold">Limit for this role: ${formAllowanceCap(parseFloat(rate), parseFloat(estimatedHours)).toFixed(2)}</span>
                    {' '}(the greater of $150 or half the pay). Need more? FxD can approve it.
                  </p>
                </div>
                {parseFloat(expenseAllowance) > formAllowanceCap(parseFloat(rate), parseFloat(estimatedHours)) && (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
                    <p className="text-xs font-bold text-amber-800 mb-2">
                      This is over the limit. The role will be saved at ${formAllowanceCap(parseFloat(rate), parseFloat(estimatedHours)).toFixed(2)} and
                      FxD will review your request for ${parseFloat(expenseAllowance).toFixed(2)}.
                    </p>
                    <textarea aria-label="What the expenses are for" value={expenseCapReason} onChange={(e) => setExpenseCapReason(e.target.value)} maxLength={1000}
                      placeholder="What are the expenses for? e.g. Round-trip flight from Denver plus two hotel nights near the venue."
                      className="w-full p-3 bg-white border rounded-xl h-20 text-sm" />
                  </div>
                )}
                {parseFloat(expenseAllowance) > 0 && (
                  <>
                    <div>
                      <p className="text-xs font-bold text-slate-500 uppercase mb-2">Covered expenses (none checked = any)</p>
                      <div className="flex flex-wrap gap-x-4 gap-y-2">
                        {EXPENSE_CATEGORIES.map(c => (
                          <label key={c.value} className="flex items-center gap-2 text-sm text-slate-700">
                            <input type="checkbox" checked={expenseCategories.includes(c.value)}
                              onChange={(e) => setExpenseCategories(prev => e.target.checked ? [...prev, c.value] : prev.filter(v => v !== c.value))} />
                            {c.label}
                          </label>
                        ))}
                      </div>
                    </div>
                    <textarea aria-label="Expense rules" value={expenseNotes} onChange={(e) => setExpenseNotes(e.target.value)} maxLength={500}
                      placeholder="Expense rules, e.g. Mileage at the IRS rate from your home ZIP. Parking at Lot C only."
                      className="w-full p-3 bg-white border rounded-xl h-20 text-sm" />
                  </>
                )}
              </div>

              <div className="pt-2 border-t border-slate-100 flex justify-end gap-3">
                  <button type="button" onClick={resetForm} className="px-6 py-3 font-bold text-slate-500 hover:text-slate-600">Cancel</button>
                  <button type="submit" className="bg-secondary text-primary font-bold px-8 py-3 rounded-xl hover:bg-teal-600 transition-colors shadow-md">
                      {editingJobId ? 'Update Role' : 'Save Role'}
                  </button>
              </div>
            </form>
          </div>
        )}

        {/* APPLICANT CARDS */}
        <div className="space-y-6">
          {jobs.map(job => {
            const laborCost = job.rate_type === 'hourly' ? (job.rate * (job.estimated_hours || 0)) : job.rate
            const platformFee = Math.round(laborCost * 100 * platformFeeRate(userTier)) / 100 // Matches fund-job (rates in src/config/platformFees.ts)
            const { expenseCents, expenseFeeCents } = expenseFunding(job.expense_allowance, userTier) // Matches fund-job
            const expenseHold = expenseCents / 100
            const expenseProcessing = expenseFeeCents / 100
            const totalToFund = laborCost + platformFee + expenseHold + expenseProcessing

            return (
                <div key={job.id} className="bg-white rounded-2xl border shadow-sm overflow-hidden">
                  <div className="p-6 bg-slate-50/50 border-b flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
                    <div>
                      <h3 className="text-xl font-black text-primary">{job.title}</h3>
                      <div className="flex items-center gap-4 mt-1 text-sm text-slate-600">
                          <span className="font-bold bg-white border px-2 py-0.5 rounded">
                            {safeFormatDate(job.start_date)} 
                            {job.end_date && job.end_date !== job.start_date ? ` - ${safeFormatDate(job.end_date)}` : ''}
                          </span>
                          <span className="text-slate-500">|</span>
                          <span className="font-bold text-green-600">
                            ${job.rate}/{job.rate_type === 'hourly' ? 'hr' : 'flat'}
                            {job.rate_type === 'hourly' && <span className="text-slate-500 font-normal text-xs ml-1">(Est. Total: ${laborCost.toFixed(2)})</span>}
                          </span>
                      </div>
                      {job.description && <p className="text-xs text-slate-500 mt-2 max-w-xl">{job.description}</p>}
                      {expenseHold > 0 && (
                        <p className="text-xs text-slate-500 mt-1">🧾 Expense allowance: <span className="font-bold">${expenseHold.toFixed(2)}</span> per hire</p>
                      )}
                      {(() => {
                        const latest = capRequestsByJob[job.id]?.[0]
                        if (!latest || latest.status === 'approved') return null
                        return latest.status === 'pending'
                          ? <p className="text-xs text-amber-700 mt-1">⏳ FxD is reviewing your request for a ${Number(latest.requested_allowance).toFixed(2)} allowance.</p>
                          : <p className="text-xs text-slate-500 mt-1">FxD didn’t approve a ${Number(latest.requested_allowance).toFixed(2)} allowance{latest.admin_note ? `: ${latest.admin_note}` : '.'}</p>
                      })()}
                    </div>
                    <div className="flex gap-3">
                      <button onClick={() => handleEditClick(job)} className="text-xs font-bold uppercase text-slate-500 hover:text-primary">✎ Edit</button>
                      <button onClick={() => setInviteModalData({ open: true, jobId: job.id, jobTitle: job.title })} className="text-xs font-bold uppercase text-slate-500 hover:text-secondary-ink">✉️ Invite</button>
                      <button onClick={() => handleDeleteJob(job.id)} className="text-xs font-bold uppercase text-slate-500 hover:text-red-600">Delete</button>
                    </div>
                  </div>
                  
                  {/* Applications List */}
                  <div className="p-6 space-y-3 bg-white">
                    {job.applications?.length === 0 ? (
                        <p className="text-center text-sm text-slate-500 italic py-2">No applicants yet.</p>
                    ) : (
                        job.applications?.map((app: any) => {
                          const hasBeenReviewed = job.reviews?.some((r: any) => r.reviewee_id === app.applicant_id)
                          const canBePaid = app.profiles?.payouts_enabled

                          return (
                          <div key={app.id} className="bg-white border rounded-xl shadow-sm hover:shadow-md transition-shadow">
                          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-4 gap-4">
                            <div className="flex items-center gap-3">
                              <div className="h-10 w-10 bg-slate-200 rounded-full overflow-hidden shrink-0">
                                {app.profiles?.avatar_url && <img src={app.profiles.avatar_url} alt={`${app.profiles.full_name}'s avatar`} className="object-cover h-full w-full" />}
                              </div>
                              <div>
                                <div className="flex items-center gap-2">
                                  <Link href={`/profile/${app.applicant_id}`} className="font-bold hover:underline text-primary">{app.profiles?.full_name}</Link>
                                  {isContractorPro(app.profiles?.plan_tier) && <ProBadge />}
                                </div>
                                <p className={`text-xs uppercase font-bold ${
                                    app.status === 'approved' ? 'text-green-600' : 
                                    app.status === 'rejected' ? 'text-red-400' : 'text-slate-500'
                                }`}>{app.status}</p>
                                <CompletedJobsBadge count={app.profiles?.completed_jobs} />
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <button onClick={() => handleOpenChat(job.id, app.id, app.applicant_id, app.profiles?.full_name)} className="text-xs font-bold text-blue-600 bg-blue-50 px-3 py-1.5 rounded-lg hover:bg-blue-100 transition-colors">
                                💬 Chat
                              </button>
                              
                              {/* 1. Pending: Offer Hire & Fund with Price Breakdown */}
                              {app.status === 'pending' && (
                                <div className="flex flex-wrap items-center justify-end gap-2">
                                  <button onClick={() => handleAppStatus(app.id, 'rejected')} className="px-3 py-1.5 text-xs font-bold text-red-700 bg-red-50 rounded-lg hover:bg-red-100 transition-colors">
                                    Decline
                                  </button>
                                  
                                  {/* FIX: Gated button based on payouts_enabled */}
                                  <button 
                                    onClick={() => handleHireAndFund(app.id)} 
                                    disabled={!canBePaid || isFunding === app.id}
                                    className="px-4 py-1.5 text-xs font-bold text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                                    title={!canBePaid ? 'This contractor hasn’t set up their payouts yet.' : `Labor: $${laborCost.toFixed(2)} + ${feePercentLabel(userTier)} Platform Fee: $${platformFee.toFixed(2)}`
                                      + (expenseHold > 0 ? ` + Expense allowance: $${expenseHold.toFixed(2)}${expenseProcessing > 0 ? ` + Processing: $${expenseProcessing.toFixed(2)}` : ''} (unused is refunded)` : '')}
                                  >
                                    {isFunding === app.id ? 'Processing...' : `Hire & Pay ($${totalToFund.toFixed(2)})`}
                                  </button>
                                  <span className="basis-full text-right text-[11px] text-slate-500">Held by FxD until you release it after the event</span>
                                </div>
                              )}
                              
                              {/* 2. Approved & Paid For: Show Locked Badge & Action Buttons */}
                              {app.status === 'approved' && app.funding_status === 'funded' && app.payment_status !== 'paid' && (
                                <div className="flex flex-wrap items-start justify-end gap-2">
                                  <span className="text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-lg self-center">
                                    🔒 Paid, held until you release it
                                  </span>
                                  <CancelRoleButton applicationId={app.id} contractorName={app.profiles?.full_name || 'Contractor'} onDone={loadEventData} />
                                  {app.hours_flagged_at ? (
                                    <span className="text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-lg self-center">
                                      Problem reported. FxD is reviewing; auto-release is paused.
                                    </span>
                                  ) : job.rate_type === 'hourly' && !app.hours_submitted_at && (app.actual_hours === null || app.actual_hours === undefined) ? (
                                    <button onClick={() => setLoggingHoursApp({ app, job })} className="bg-slate-900 text-white hover:bg-slate-800 px-4 py-2 rounded-lg text-sm font-bold transition-colors">
                                      Log Hours
                                    </button>
                                  ) : (
                                    <ReleasePayoutButton applicationId={app.id} rateType={job.rate_type} fundedLaborCents={app.funded_labor_cents}
                                      hourlyRate={job.rate}
                                      defaultHours={job.rate_type === 'hourly' ? (app.submitted_hours ?? app.actual_hours ?? null) : null}
                                      submittedHours={app.submitted_hours ?? null} />
                                  )}
                                  {app.hours_submitted_at && !app.hours_flagged_at && (
                                    <div className="basis-full text-right text-xs text-slate-600">
                                      <p>
                                        <strong>{app.profiles?.full_name || 'Contractor'}</strong> {job.rate_type === 'hourly' ? `submitted ${app.submitted_hours} hours` : 'marked the job complete'}.
                                        {' '}Pay is released automatically after {fmtDeadline(app.auto_release_at)} unless you approve, adjust or report a problem.
                                      </p>
                                      {app.hours_note && <p className="mt-1 italic">“{app.hours_note}”</p>}
                                      <div className="mt-1"><ReportHoursProblem applicationId={app.id} onDone={loadEventData} /></div>
                                    </div>
                                  )}
                                </div>
                              )}

                              {/* 2b. No-show reported: waiting out the contractor's dispute window */}
                              {app.funding_status === 'no_show_reported' && app.payment_status !== 'paid' && (
                                new Date(app.dispute_deadline) > new Date() ? (
                                  <span className="text-xs font-bold text-red-700 bg-red-50 border border-red-200 px-2.5 py-1 rounded-lg">
                                    No-show reported. Refund unlocks {fmtDeadline(app.dispute_deadline)} unless the contractor disputes it.
                                  </span>
                                ) : (
                                  <button onClick={() => finishNoShowRefund(app.id)} disabled={finishingId === app.id}
                                    className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50">
                                    {finishingId === app.id ? 'Refunding...' : 'Finish no-show refund'}
                                  </button>
                                )
                              )}
                              {app.funding_status === 'disputed' && app.payment_status !== 'paid' && (
                                <span className="text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-lg">
                                  The contractor disputed the no-show. FxD is reviewing; the payment stays held.
                                </span>
                              )}
                              {app.funding_status === 'settling' && (
                                <span className="text-xs font-bold text-slate-600 bg-slate-100 px-2.5 py-1 rounded-lg">Cancellation processing...</span>
                              )}
                              {app.funding_status === 'refunded' && (
                                <span className="text-xs font-bold text-slate-600 bg-slate-100 border border-slate-200 px-2.5 py-1 rounded-lg">
                                  Cancelled ({cancelReasonLabel(app.cancel_reason).toLowerCase()})
                                  {app.cancel_resolution === 'refund_failed' ? ' · refund pending with FxD' : typeof app.refunded_cents === 'number' ? ` · $${(app.refunded_cents / 100).toFixed(2)} refunded` : ''}
                                  {app.late_cancel_cents > 0 ? ` · $${(app.late_cancel_cents / 100).toFixed(2)} late-cancel pay` : ''}
                                </span>
                              )}

                              {/* 3. Approved but Unfunded Edge Case */}
                              {app.status === 'approved' && !CLOSED_OR_HELD.includes(app.funding_status) && app.payment_status !== 'paid' && (
                                <button onClick={() => handleHireAndFund(app.id)} disabled={!canBePaid || isFunding === app.id} className="px-3 py-1.5 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg hover:bg-amber-100 disabled:opacity-50">
                                  ⚠️ Fund Payment (${totalToFund.toFixed(2)})
                                </button>
                              )}
                              
                              {/* 4. Complete & Paid */}
                              {app.payment_status === 'paid' && (
                                <div className="flex items-center gap-2">
                                  <span className="px-3 py-1.5 text-xs font-bold text-slate-600 bg-slate-100 rounded-lg border border-slate-200">
                                    ✓ Contractor Paid
                                  </span>
                                  <Link href={`/statements/${app.id}`} className="px-3 py-1.5 text-xs font-bold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50">
                                    Statement
                                  </Link>
                                  {/* FIX: Hide Rate button if review exists */}
                                  {!hasBeenReviewed && (
                                    <button onClick={() => openReviewModal(app, job)} className="px-3 py-1.5 text-xs font-bold text-yellow-800 bg-yellow-50 border border-yellow-200 rounded-lg hover:bg-yellow-100">
                                      Rate
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                          {(expensesByApp[app.id]?.length ?? 0) > 0 && (
                            <ExpenseReviewList
                              expenses={expensesByApp[app.id]}
                              allowanceCents={app.funded_expense_cents || 0}
                              editable={app.status === 'approved' && app.funding_status === 'funded' && app.payment_status !== 'paid'}
                              onChanged={loadEventData}
                            />
                          )}
                          </div>
                          )
                        })
                    )}
                  </div>
                </div>
            )
          })}
        </div>
      </div>

      {/* MODALS */}
      {reviewModalOpen && (
        <div className="fixed inset-0 bg-black/50 z-[100] flex items-center justify-center p-4">
          <div ref={reviewDialogRef} role="dialog" aria-modal="true" aria-labelledby="event-review-title" tabIndex={-1} className="outline-none bg-white rounded-2xl p-8 max-w-md w-full">
            <h3 id="event-review-title" className="text-2xl font-black mb-4">Review {reviewTarget?.name}</h3>
            <div className="flex gap-2 mb-4">
                {[1,2,3,4,5].map(star => (
                    <button key={star} type="button" aria-label={`Rate ${star} out of 5`} aria-pressed={rating === star} onClick={() => setRating(star)} className={`text-2xl ${rating >= star ? 'text-yellow-400' : 'text-slate-200'}`}><span aria-hidden="true">★</span></button>
                ))}
            </div>
            <textarea aria-label="Review comment" value={comment} onChange={(e) => setComment(e.target.value)} className="w-full p-4 bg-slate-50 border rounded-xl h-32 mb-6" placeholder="Leave a comment..." />
            <div className="flex gap-3">
                <button onClick={() => setReviewModalOpen(false)} className="flex-1 py-3 font-bold text-slate-500">Cancel</button>
                <button onClick={submitReview} className="flex-1 bg-secondary text-primary font-bold py-3 rounded-xl">Submit</button>
            </div>
          </div>
        </div>
      )}

      {showBulkMessage && (
        <BulkMessageModal
          eventId={eventId}
          eventTitle={event?.title}
          jobs={jobs}
          hasHub={isOrganizerHub(userTier)}
          onClose={() => setShowBulkMessage(false)}
        />
      )}

      {inviteModalData.open && (
        <InviteTalentModal eventId={eventId} jobId={inviteModalData.jobId} jobTitle={inviteModalData.jobTitle} onClose={() => setInviteModalData({ open: false })} />
      )}

      {activeChat && currentUserId && (
        <ChatWindow 
          conversationId={activeChat.id}
          currentUserId={currentUserId} 
          otherUserName={activeChat.name}
          onClose={() => setActiveChat(null)}
        />
      )}

      {loggingHoursApp && (
        <LogHoursModal 
          applicationId={loggingHoursApp.app.id}
          contractorName={loggingHoursApp.app.profiles?.full_name}
          hourlyRate={loggingHoursApp.job.rate}
          estimatedHours={loggingHoursApp.job.estimated_hours || 0}
          onClose={() => { setLoggingHoursApp(null); loadEventData() }}
        />
      )}
    </div>
  )
}