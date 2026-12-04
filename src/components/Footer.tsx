import Link from 'next/link'

export default function Footer() {
  return (
    <footer className="bg-primary text-white py-8 border-t border-white/10">
      <div className="max-w-7xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-center gap-3 sm:gap-6 text-sm">
        <p>&copy; {new Date().getFullYear()} FxD Events. WORK = F x D.</p>
        <nav aria-label="Footer" className="flex flex-wrap justify-center gap-x-5 gap-y-2 text-slate-300">
          <Link href="/jobs" className="hover:text-white transition-colors">Job Board</Link>
          <Link href="/pricing" className="hover:text-white transition-colors">Pricing</Link>
          <Link href="/help" className="hover:text-white transition-colors">Help</Link>
          <Link href="/privacy" className="hover:text-white transition-colors">Privacy</Link>
          <Link href="/accessibility" className="hover:text-white transition-colors">Accessibility</Link>
        </nav>
      </div>
    </footer>
  )
}
