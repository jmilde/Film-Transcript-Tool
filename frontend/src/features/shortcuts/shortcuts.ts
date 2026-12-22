/** Seconds per arrow-key nudge with Shift held — finer than the ±5s skip. */
export const FINE_SKIP_SECONDS = 1

export interface ShortcutInfo {
  /** Alternative key combos, each as key caps, e.g. `[['J'], ['←']]`. */
  combos: string[][]
  description: string
}

export interface ShortcutGroup {
  title: string
  /** `video` groups only apply (and are only listed) in the video workspace. */
  scope: 'video' | 'global'
  shortcuts: ShortcutInfo[]
}

/**
 * Every keyboard shortcut, in one place so the shortcuts dialog and the
 * player's tooltips can't drift from what the handlers actually do. J/K/L
 * follow the Premiere/Avid/Resolve convention, minus true reverse playback
 * (browsers can't play backwards reliably): J brakes a fast shuttle instead.
 */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'Playback',
    scope: 'video',
    shortcuts: [
      { combos: [['Space']], description: 'Play / pause' },
      { combos: [['K']], description: 'Pause' },
      { combos: [['L']], description: 'Play; press again while playing to speed up' },
      {
        combos: [['J']],
        description: 'Slow down while playing faster than 1×; otherwise skip back 5 seconds',
      },
      { combos: [['Shift', 'L']], description: 'Faster (one speed step)' },
      { combos: [['Shift', 'J']], description: 'Slower (one speed step, down to 0.5×)' },
      { combos: [['←'], ['→']], description: 'Skip back / forward 5 seconds' },
      {
        combos: [
          ['Shift', '←'],
          ['Shift', '→'],
        ],
        description: 'Skip back / forward 1 second',
      },
      { combos: [['F']], description: 'Toggle fullscreen' },
    ],
  },
  {
    title: 'Transcript',
    scope: 'video',
    shortcuts: [
      { combos: [['⌘/Ctrl', 'S']], description: 'Save' },
      { combos: [['Delete']], description: 'Delete the selected words' },
      {
        combos: [['Alt', 'I']],
        description: 'Set the selected word’s start to the playhead',
      },
      {
        combos: [['Alt', 'O']],
        description: 'Set the selected word’s end to the playhead',
      },
    ],
  },
  {
    title: 'General',
    scope: 'global',
    shortcuts: [
      { combos: [['⌘/Ctrl', 'F']], description: 'Search' },
      { combos: [['?']], description: 'Show keyboard shortcuts' },
    ],
  },
]

/** True when the key belongs to a text field the user is typing in. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  const tag = el?.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    !!el?.isContentEditable ||
    // Fallback where `isContentEditable` isn't implemented (jsdom).
    !!el?.closest?.('[contenteditable="true"]')
  )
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
