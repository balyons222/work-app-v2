'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/src/utils/supabase/client'
import { useParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import toast from 'react-hot-toast'
import ChatWindow from '@/src/components/ChatWindow'
import { PUBLIC_PROFILE_COLUMNS } from '@/src/utils/profileColumns'
import CompletedJobsBadge from '@/src/components/CompletedJobsBadge'

export default function ProfilePage() {
  const [profile, setProfile] = useState<any>(null)
  const [reviews, setReviews] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [currentUser, setCurrentUser] = useState<any>(null)
  
  // Control how many reviews are visible (Default 3)
  const [visibleCount, setVisibleCount] = useState(3)
  const [activeChat, setActiveChat] = useState<{ id: string, name: string } | null>(null)

  const supabase = createClient()
  const params = useParams()
  const router = useRouter()
  const userId = params?.id as string

  useEffect(() => {
    loadProfile()
  }, [userId])

  async function loadProfile() {
    const { data: { user } } = await supabase.auth.getUser()
    setCurrentUser(user)

    // 1. Fetch Profile Info
    const { data, error } = await supabase
      .from('profiles')
      .select(PUBLIC_PROFILE_COLUMNS)
      .eq('id', userId)
      .single()

    if (error) {
      toast.error('User not found')
      router.push('/dashboard')
      return
    }
    setProfile(data)

    // 2. Fetch Reviews
    const { data: reviewsData } = await supabase
      .from('reviews')
      .select(`
        *,
        reviewer:profiles!reviewer_id ( full_name, avatar_url, role )
      `)
      .eq('reviewee_id', userId)
      .neq('status', 'removed') 
      .order('created_at', { ascending: false })

    setReviews(reviewsData || [])
    setLoading(false)
  }

  const handleReport = async (reviewId: string) => {
    const reason = prompt("Why are you reporting this review? (e.g. Spam, Harassment, Fake)")
    if (!reason) return

    const { error } = await supabase
      .from('reviews')
      .update({ 
        status: 'flagged',
        report_reason: reason 
      })
      .eq('id', reviewId)

    if (error) {
      toast.error("Could not report review.")
    } else {
      toast.success("Review flagged for admin attention.")
    }
  }

  const handleMessageUser = async () => {
    if (!currentUser) {
      toast.error('Please log in to message this user.')
      router.push('/login')
      return
    }

    const toastId = toast.loading('Opening secure chat...')

    const { data: existingChat } = await supabase
      .from('conversations')
      .select('id')
      .or(`and(worker_id.eq.${userId},organizer_id.eq.${currentUser.id}),and(worker_id.eq.${currentUser.id},organizer_id.eq.${userId})`)
      .limit(1)
      .maybeSingle()

    if (existingChat) {
      toast.dismiss(toastId)
      setActiveChat({ id: existingChat.id, name: profile.full_name })
    } else {
      const isOrganizer = currentUser.role === 'organizer'
      const { data: newChat, error } = await supabase
        .from('conversations')
        .insert({
          worker_id: isOrganizer ? userId : currentUser.id,
          organizer_id: isOrganizer ? currentUser.id : userId,
        })
        .select()
        .single()

      if (error) {
        toast.error('Could not start conversation', { id: toastId })
      } else {
        toast.dismiss(toastId)
        setActiveChat({ id: newChat.id, name: profile.full_name })
      }
    }
  }

  const averageRating = reviews.length > 0
    ? (reviews.reduce((acc, r) => acc + r.rating, 0) / reviews.length).toFixed(1)
    : 'New'

  const starCount = Math.round(Number(averageRating) || 0)

  const isContractor = ['contractor', 'worker', 'event professional'].includes((profile?.role || '').toLowerCase())

  if (loading) return <div className="p-20 text-center text-slate-500">Loading Profile...</div>

  return (
    <div className="min-h-screen bg-slate-50 py-12 px-4">
      <div className="max-w-4xl mx-auto">
        <Link href="/dashboard" className="inline-flex items-center text-sm font-bold text-slate-500 hover:text-primary mb-8 transition-colors">
          ← Back to Dashboard
        </Link>

        {/* 1. PROFILE HEADER CARD */}
        <div className="bg-white rounded-3xl shadow-sm border border-slate-200 overflow-hidden mb-8">
          <div className="h-32 bg-gradient-to-r from-slate-900 to-slate-800"></div>
          <div className="px-8 pb-8">
            <div className="relative flex justify-between items-end -mt-12 mb-6">
              <div className="h-24 w-24 rounded-full bg-white p-1 shadow-lg">
                <div className="h-full w-full rounded-full bg-slate-200 overflow-hidden flex items-center justify-center text-2xl font-bold text-slate-600">
                  {profile.avatar_url ? (
                    <img src={profile.avatar_url} alt="Profile" className="h-full w-full object-cover" />
                  ) : (
                    profile.full_name?.charAt(0)
                  )}
                </div>
              </div>
              
              <div className="flex gap-3">
                {currentUser?.id === userId ? (
                  <Link href="/setup-profile" className="bg-slate-100 text-slate-700 px-4 py-2 rounded-lg font-bold text-sm hover:bg-slate-200 transition-all">
                    Edit Profile
                  </Link>
                ) : (
                  <button 
                    onClick={handleMessageUser}
                    className="bg-primary text-white font-bold px-6 py-2 rounded-lg shadow hover:bg-slate-800 transition-all flex items-center gap-2"
                  >
                    💬 Message
                  </button>
                )}
              </div>
            </div>

            <div>
              <div className="flex items-center gap-3 mb-1">
                <h1 className="text-3xl font-black text-slate-900">{profile.full_name}</h1>
                {profile.plan_tier === 'contractor' && (
                  <span className="bg-gradient-to-r from-amber-400 to-orange-500 text-primary text-[10px] font-black uppercase tracking-widest px-2.5 py-1 rounded-full shadow-sm">
                    Pro
                  </span>
                )}
              </div>
              <p className="text-secondary-ink font-bold uppercase text-xs tracking-widest mb-4">
                {profile.role} • {profile.location || 'Location not set'}
              </p>
              {profile.typical_availability && (
                <p className="text-sm text-slate-500 -mt-2 mb-4">
                  <span className="font-bold text-slate-700">Available:</span> {profile.typical_availability}
                </p>
              )}
              
              <div className="flex flex-wrap gap-2 mb-6">
                {profile.skills && profile.skills.length > 0 ? (
                  profile.skills.map((tag: string, index: number) => (
                    <span key={index} className="px-3 py-1 bg-slate-50 border border-slate-200 rounded-full text-[10px] font-bold text-slate-500 uppercase">
                      {tag}
                    </span>
                  ))
                ) : (
                  <span className="px-3 py-1 bg-slate-50 border border-slate-200 rounded-full text-[10px] font-bold text-slate-500 uppercase">
                    {profile.role || 'General Staff'}
                  </span>
                )}
              </div>

              <div className="bg-slate-50 p-6 rounded-2xl border border-slate-100">
                <h2 className="text-xs font-black text-slate-500 uppercase tracking-widest mb-2">About</h2>
                <p className="text-slate-600 leading-relaxed whitespace-pre-line">
                  {profile.bio || "No bio provided yet."}
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* 2. PORTFOLIO GRID */}
        {profile.portfolio_urls && profile.portfolio_urls.length > 0 && (
          <div className="mb-8">
            <h2 className="text-xl font-black text-slate-900 mb-4">Portfolio</h2>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {profile.portfolio_urls.map((url: string, idx: number) => (
                <div key={idx} className="aspect-square bg-slate-100 rounded-2xl overflow-hidden shadow-sm hover:shadow-md transition-shadow border border-slate-200">
                  <img src={url} alt={`Portfolio ${idx + 1}`} className="w-full h-full object-cover" />
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 3. REPUTATION & REVIEWS */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          
          <div className="bg-white p-8 rounded-3xl border border-slate-200 shadow-sm text-center h-fit">
            <h2 className="text-xs font-black text-slate-500 uppercase tracking-widest mb-4">Reputation Score</h2>
            <div className="text-5xl font-black text-slate-900 mb-2">{averageRating}</div>
            <div className="flex justify-center gap-1 text-yellow-400 text-xl mb-2">
              {[...Array(5)].map((_, i) => (
                <span key={i} className={i < starCount ? "text-yellow-400" : "text-slate-200"}>★</span>
              ))}
            </div>
            <p className="text-xs font-bold text-slate-500 uppercase">{reviews.length} Verified Reviews</p>
            {isContractor && (
              <div className="mt-4 pt-4 border-t border-slate-100">
                <CompletedJobsBadge count={profile.completed_jobs} size="md" />
              </div>
            )}
          </div>

          <div className="md:col-span-2 space-y-6">
            <h2 className="text-xl font-black text-slate-900">Recent Feedback</h2>
            
            {reviews.length === 0 ? (
              <div className="bg-white p-12 rounded-3xl border border-dashed border-slate-200 text-center text-slate-500">
                No reviews yet. Hire this person to be the first!
              </div>
            ) : (
              <>
                {reviews.slice(0, visibleCount).map((review) => (
                  <div key={review.id} className="relative bg-white p-6 rounded-2xl border border-slate-100 shadow-sm hover:border-secondary/30 transition-all group">
                    
                    {review.status !== 'flagged' && currentUser && (
                      <button 
                        onClick={() => handleReport(review.id)}
                        className="absolute top-4 right-4 text-xs text-slate-500 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity"
                        title="Report this review"
                      >
                        🏳️ Report
                      </button>
                    )}
                    {review.status === 'flagged' && (
                      <span className="absolute top-4 right-4 text-[10px] font-bold text-red-700 bg-red-50 px-2 py-1 rounded">
                        ⚠️ Under Review
                      </span>
                    )}

                    <div className="flex justify-between items-start mb-4">
                      <div className="flex items-center gap-3">
                        <div className="h-10 w-10 rounded-full bg-slate-100 overflow-hidden">
                          {review.reviewer?.avatar_url ? (
                            <img src={review.reviewer.avatar_url} className="h-full w-full object-cover" />
                          ) : (
                            <div className="h-full w-full flex items-center justify-center font-bold text-slate-500 text-xs">
                              {review.reviewer?.full_name?.charAt(0) || '?'}
                            </div>
                          )}
                        </div>
                        <div>
                          <p className="font-bold text-slate-900 text-sm">{review.reviewer?.full_name || 'Anonymous User'}</p>
                          <p className="text-[10px] text-slate-500 uppercase font-bold">{review.reviewer?.role || 'Member'}</p>
                        </div>
                      </div>
                      <div className="flex text-yellow-400 text-sm">
                        {[...Array(5)].map((_, i) => (
                           <span key={i} className={i < review.rating ? "text-yellow-400" : "text-slate-200"}>★</span>
                        ))}
                      </div>
                    </div>
                    
                    {review.comment && (
                      <p className="text-slate-600 text-sm leading-relaxed">"{review.comment}"</p>
                    )}
                    
                    <p className="text-[10px] text-slate-500 font-bold uppercase mt-4 text-right">
                      {new Date(review.created_at).toLocaleDateString()}
                    </p>
                  </div>
                ))}

                {visibleCount < reviews.length && (
                  <button 
                    onClick={() => setVisibleCount(prev => prev + 5)}
                    className="w-full py-3 text-sm font-bold text-slate-500 bg-slate-50 hover:bg-slate-100 rounded-xl transition-colors"
                  >
                    Show More Reviews ({reviews.length - visibleCount} remaining)
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {activeChat && currentUser && (
        <ChatWindow 
          conversationId={activeChat.id}
          currentUserId={currentUser.id}
          otherUserName={activeChat.name}
          onClose={() => setActiveChat(null)}
        />
      )}
    </div>
  )
}