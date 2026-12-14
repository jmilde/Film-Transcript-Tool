import type { ReactNode } from 'react'

/** A keyboard key cap, e.g. in a tooltip or the shortcuts dialog. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex min-w-[1.5em] items-center justify-center rounded border border-border bg-surface-raised px-1.5 font-mono text-small text-text">
      {children}
    </kbd>
  )
}
