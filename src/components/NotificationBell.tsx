'use client'

import { useState, useEffect, useRef } from 'react'
import { createClient } from '@/src/utils/supabase/client'
import { useRouter } from 'next/navigation'
import Link from 'next/link'

export default function NotificationBell({ userId }: { userId: string }) {
  const [notifications, setNotifications] = useState<any[]>([])
  const [isOpen, setIsOpen] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const supabase = createClient()
  const router = useRouter()
  const dropdownRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    fetchNotifications()

    // Optional: Realtime subscription could go here
    const interval = setInterval(fetchNotifications, 30000) // Poll every 30s
    return () => clearInterval(interval)
  }, [])

  // Close dropdown if clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [])

  async function fetchNotifications() {
    const { data } = await supabase
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(10)
    
    if (data) {
      setNotifications(data)
      setUnreadCount(data.filter(n => !n.is_read).length)
    }
  }

  const markRead = async (n: any) => {
    if (n.is_read) return
    setNotifications(prev => prev.map(x => (x.id === n.id ? { ...x, is_read: true } : x)))
    setUnreadCount(prev => Math.max(0, prev - 1))
    await supabase.from('notifications').update({ is_read: true }).eq('id', n.id)
  }

  const go = (link: string) => {
    setIsOpen(false)
    setExpandedId(null)
    // Already on that page (e.g. an expense notice while viewing the event): a client-side push
    // to the same URL does nothing, and this page's data predates the notice, so reload it
    const target = new URL(link, window.location.origin)
    if (target.pathname === window.location.pathname && target.search === window.location.search) {
      window.location.reload()
      return
    }
    router.push(link)
  }

  // Message notices open the chat directly. Everything else expands in place to show the
  // full text, with a View button for the related page.
  const isChatLink = (link?: string | null) => !!link && link.startsWith('/messages')
  // Invitations link to a job or event: say what the button does, like the email does
  const viewLabel = (link: string) =>
    link.startsWith('/jobs/') ? 'View job & apply →' : link.startsWith('/events/') ? 'View event & apply →' : 'View →'
  const handleClick = (n: any) => {
    markRead(n)
    if (isChatLink(n.link)) return go(n.link)
    setExpandedId(prev => (prev === n.id ? null : n.id))
  }

  const handleMarkAllRead = async () => {
    await supabase.from('notifications').update({ is_read: true }).eq('user_id', userId)
    setNotifications(prev => prev.map(n => ({ ...n, is_read: true })))
    setUnreadCount(0)
  }

  return (
    <div className="relative" ref={dropdownRef}>
      {/* 🔔 BELL BUTTON */}
      <button 
        onClick={() => setIsOpen(!isOpen)}
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
        aria-expanded={isOpen}
        className="relative p-2 rounded-full text-slate-500 hover:bg-slate-100 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-6 h-6">
          <path strokeLinecap="round" strokeLinejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
        </svg>
        
        {/* 🔴 RED DOT BADGE */}
        {unreadCount > 0 && (
          <span className="absolute top-1 right-1 h-3 w-3 bg-red-500 rounded-full border-2 border-white"></span>
        )}
      </button>

      {/* 📜 DROPDOWN MENU */}
      {isOpen && (
        <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl shadow-xl border border-slate-100 overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-200 origin-top-right">
          <div className="p-3 border-b border-slate-100 flex justify-between items-center bg-slate-50">
            <h3 className="text-xs font-bold text-slate-500 uppercase tracking-widest">Notifications</h3>
            {unreadCount > 0 && (
              <button onClick={handleMarkAllRead} className="text-[10px] font-bold text-secondary-ink hover:underline">
                Mark all read
              </button>
            )}
          </div>

          <div className="max-h-[420px] overflow-y-auto">
            {notifications.length === 0 ? (
              <div className="p-6 text-center text-slate-500 text-sm">No new notifications.</div>
            ) : (
              notifications.map((n) => {
                const expanded = expandedId === n.id
                return (
                <div 
                  key={n.id}
                  role="button"
                  tabIndex={0}
                  aria-expanded={isChatLink(n.link) ? undefined : expanded}
                  onClick={() => handleClick(n)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick(n) } }}
                  className={`p-4 border-b border-slate-50 cursor-pointer transition-colors hover:bg-slate-50 ${!n.is_read ? 'bg-blue-50/30' : ''} ${expanded ? 'bg-slate-50' : ''}`}
                >
                  <div className="flex gap-3">
                    <div className={`mt-1 h-2 w-2 rounded-full flex-shrink-0 ${!n.is_read ? 'bg-secondary' : 'bg-transparent'}`} />
                    <div>
                      <p className={`text-sm ${!n.is_read ? 'font-bold text-slate-900' : 'font-medium text-slate-600'}`}>
                        {n.title}
                      </p>
                      <p className={`text-xs text-slate-500 mt-1 break-words ${expanded ? 'whitespace-pre-line' : 'line-clamp-2'}`}>{n.message}</p>
                      <div className="flex items-center justify-between gap-2 mt-2">
                        <p className="text-[10px] text-slate-500">
                          {new Date(n.created_at).toLocaleDateString()}
                        </p>
                        {expanded && n.link && n.link !== '#' && (
                          <button
                            onClick={e => { e.stopPropagation(); go(n.link) }}
                            className="text-xs font-bold text-primary bg-secondary px-3 py-1 rounded-lg hover:opacity-90"
                          >
                            {viewLabel(n.link)}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}