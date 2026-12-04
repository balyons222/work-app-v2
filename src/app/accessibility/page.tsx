import type { ReactNode } from 'react'
import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = {
  title: 'Accessibility | FxD Events',
  description: 'Our commitment to making FxD Events usable by everyone, and how to report an accessibility problem.',
}

const CONTACT_EMAIL = 'hello@fxdevents.com'

const H = ({ children }: { children: ReactNode }) => (
  <h2 className="font-bold text-slate-800 text-lg mt-8 mb-2">{children}</h2>
)

export default function AccessibilityPage() {
  return (
    <div className="min-h-screen bg-slate-50 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-3xl mx-auto bg-white rounded-3xl shadow-sm border border-slate-200 p-8 md:p-12">
        <h1 className="text-3xl font-black text-primary mb-8">Accessibility</h1>

        <div className="space-y-4 text-slate-600 leading-relaxed">
          <p>Last Updated: December 3, 2026</p>

          <p>
            FxD Events should work for everyone who staffs and runs events, including people who use screen readers,
            keyboard navigation, magnification, voice control, or other assistive technology.
          </p>

          <H>Our Standard</H>
          <p>
            We aim to meet the{' '}
            <a href="https://www.w3.org/TR/WCAG21/" className="text-secondary-ink font-bold hover:underline" target="_blank" rel="noopener noreferrer">
              Web Content Accessibility Guidelines (WCAG) 2.1, Level AA
            </a>
            . We consider fxdevents.com partially conformant: most of the site meets the standard, and we are
            working on the parts that don&apos;t yet.
          </p>

          <H>What We Do</H>
          <ul className="list-disc pl-6 space-y-2">
            <li>Text and controls are designed to meet WCAG color contrast requirements.</li>
            <li>Forms have labels that screen readers announce, and every feature can be reached with a keyboard.</li>
            <li>Dialogs can be closed with the Esc key and keep keyboard focus inside them while open.</li>
            <li>A &quot;Skip to main content&quot; link appears when you press Tab at the top of any page.</li>
            <li>Images have text descriptions, and pages can be zoomed up to 200% without losing content.</li>
            <li>We check new features for accessibility before release and test the site regularly with automated tools.</li>
          </ul>

          <H>Third-Party Services</H>
          <p>
            Some steps happen on services run by our partners, such as payment setup, payouts, and checkout (Stripe) and
            Google sign-in. Those pages are maintained by those companies under their own accessibility programs. If
            you have trouble with one of them, let us know and we&apos;ll help you complete the task.
          </p>

          <H>Report a Problem</H>
          <p>
            If something on FxD Events is hard to use with your assistive technology, or you need information in a
            different format, email{' '}
            <a href={`mailto:${CONTACT_EMAIL}?subject=Accessibility`} className="text-secondary-ink font-bold hover:underline">{CONTACT_EMAIL}</a>{' '}
            with &quot;Accessibility&quot; in the subject. Please tell us the page you were on, what you were trying to
            do, and the browser and assistive technology you use. We read every report and will follow up with you,
            and we can help you finish what you were doing in the meantime.
          </p>

          <p>
            For general help using the site, see the <Link href="/help" className="text-secondary-ink font-bold hover:underline">Help Center</Link>.
          </p>
        </div>
      </div>
    </div>
  )
}
