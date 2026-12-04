'use client'

import { useEffect, useRef } from 'react'

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'textarea:not([disabled])', 'select:not([disabled])',
  'input:not([disabled]):not([type="hidden"])', '[tabindex]:not([tabindex="-1"])',
].join(',')

/**
 * Keyboard behavior for a modal dialog. Attach the returned ref to the dialog panel
 * (the element with role="dialog"), and give that panel tabIndex={-1}.
 * - Moves focus into the dialog when it opens, so screen readers announce its title
 * - Esc calls onClose
 * - Tab and Shift+Tab stay inside the dialog
 * - Focus returns to whatever was focused before (usually the button that opened it)
 */
export function useDialog<T extends HTMLElement = HTMLDivElement>(onClose?: () => void, open = true) {
  const ref = useRef<T>(null)
  const onCloseRef = useRef(onClose)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const panel = ref.current
    if (!open || !panel) return

    const previous = document.activeElement as HTMLElement | null
    panel.focus()

    const focusable = () =>
      Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => el.offsetParent !== null)

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (onCloseRef.current) {
          e.preventDefault()
          onCloseRef.current()
        }
        return
      }
      if (e.key !== 'Tab') return
      const items = focusable()
      if (items.length === 0) {
        e.preventDefault()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      if (e.shiftKey && (active === first || active === panel || !panel.contains(active))) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      if (previous && document.contains(previous)) previous.focus()
    }
  }, [open])

  return ref
}
