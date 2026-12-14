/** Seconds per arrow-key nudge with Shift held — finer than the ±5s skip. */
export const FINE_SKIP_SECONDS = 1

export interface ShortcutInfo {
  /** Key caps as shown to the user, e.g. `['Shift', '←']`. */
  keys: string[]
  description: string
}

export interface ShortcutGroup {
  title: string
  shortcuts: ShortcutInfo[]
}

/**
 * Every keyboard shortcut in the video workspace, in one place so the
 * shortcuts dialog and the player's tooltips can't drift from what the
 * handlers actually do. J/K/L follow the Premiere/Avid/Resolve convention.
 */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'Playback',
    shortcuts: [
      { keys: ['Space'], description: 'Play / pause' },
      { keys: ['K'], description: 'Pause' },
      { keys: ['L'], description: 'Play; press again while playing to speed up' },
      { keys: ['J'], description: 'Skip back 5 seconds' },
      { keys: ['←'], description: 'Skip back 5 seconds' },
      { keys: ['→'], description: 'Skip forward 5 seconds' },
      { keys: ['Shift', '←'], description: 'Skip back 1 second' },
      { keys: ['Shift', '→'], description: 'Skip forward 1 second' },
      { keys: ['F'], description: 'Toggle fullscreen' },
    ],
  },
  {
    title: 'Transcript',
    shortcuts: [
      { keys: ['⌘/Ctrl', 'F'], description: 'Search' },
      { keys: ['⌘/Ctrl', 'S'], description: 'Save' },
      { keys: ['Delete'], description: 'Delete the selected words' },
    ],
  },
  {
    title: 'General',
    shortcuts: [{ keys: ['?'], description: 'Show keyboard shortcuts' }],
  },
]

/** True when the key belongs to a text field the user is typing in. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  const tag = el?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el?.isContentEditable
}

const ARROW_WIDGETS = '[role="combobox"], [role="listbox"], [role="menu"], [role="slider"]'

/**
 * True when the focused element uses this key itself: Radix selects/menus
 * navigate with the arrows, and a button (or those widgets) activates on
 * Space. A focused button doesn't block the arrows, so clicking Play and
 * then pressing → still skips.
 */
export function ownsKey(target: EventTarget | null, key: 'space' | 'arrow'): boolean {
  const el = target as HTMLElement | null
  const selector = key === 'space' ? `button, ${ARROW_WIDGETS}` : ARROW_WIDGETS
  return !!el?.closest?.(selector)
}
