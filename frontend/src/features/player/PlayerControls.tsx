import { formatTime } from './format'
import { SPEED_OPTIONS } from './usePlaybackSpeed'
import { Select } from '../../components/ui/Select'
import { Kbd } from '../../components/ui/Kbd'
import { Tooltip } from '../../components/ui/Tooltip'
import type { ReactElement } from 'react'
import {
  Keyboard as KeyboardIcon,
  Pause as PauseIcon,
  Play as PlayIcon,
  SkipBack as SkipBackIcon,
  SkipForward as SkipForwardIcon,
} from 'lucide-react'

export const SKIP_SECONDS = 5

const SPEED_SELECT_OPTIONS = SPEED_OPTIONS.map((s) => ({ value: String(s), label: `${s}x` }))

interface PlayerControlsProps {
  currentTime: number
  duration: number
  playing: boolean
  speed: number
  onTogglePlay: () => void
  /** Called with a signed delta in seconds (±`SKIP_SECONDS`). */
  onSkip: (seconds: number) => void
  onSpeedChange: (speed: number) => void
  /**
   * Set by the workspace player, whose keyboard shortcuts are live: buttons
   * then show a tooltip naming their key, plus a button opening the
   * shortcuts dialog. Omitted by `ClipPreviewPlayer`, which has no shortcuts.
   */
  onShowShortcuts?: () => void
}

/** A control's hover hint: a styled tooltip with its key when shortcuts are
 * live, else the plain native `title`. */
function Hint({
  label,
  keys,
  enabled,
  children,
}: {
  label: string
  keys: string[]
  enabled: boolean
  children: ReactElement
}) {
  if (!enabled) return children
  return (
    <Tooltip
      content={
        <span className="flex items-center gap-2">
          {label}
          {keys.map((key) => (
            <Kbd key={key}>{key}</Kbd>
          ))}
        </span>
      }
    >
      {children}
    </Tooltip>
  )
}

/**
 * The play/pause/skip/speed control row shared by `VideoPlayer` (wired to
 * the global playback store) and `ClipPreviewPlayer` (wired to local state),
 * so both players present identical chrome regardless of which state they
 * read from. Purely presentational — all playback state and DOM/video-ref
 * access lives in the caller.
 */
export function PlayerControls({
  currentTime,
  duration,
  playing,
  speed,
  onTogglePlay,
  onSkip,
  onSpeedChange,
  onShowShortcuts,
}: PlayerControlsProps) {
  const hints = onShowShortcuts !== undefined
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Hint label="Skip back 5s" keys={['J', '←']} enabled={hints}>
          <button
            type="button"
            aria-label="Skip back 5 seconds"
            aria-keyshortcuts={hints ? 'J ArrowLeft' : undefined}
            title={hints ? undefined : 'Skip back 5s'}
            onClick={() => onSkip(-SKIP_SECONDS)}
            className="rounded-lg p-1.5 text-text-muted hover:bg-glass"
          >
            <SkipBackIcon className="h-5 w-5" />
          </button>
        </Hint>
        <Hint label={playing ? 'Pause' : 'Play'} keys={['Space']} enabled={hints}>
          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Play'}
            aria-keyshortcuts={hints ? 'Space' : undefined}
            title={hints ? undefined : playing ? 'Pause' : 'Play'}
            onClick={onTogglePlay}
            className="rounded-lg bg-brand p-2 text-text-inverted hover:bg-brand-hover"
          >
            {playing ? <PauseIcon className="h-5 w-5" /> : <PlayIcon className="h-5 w-5" />}
          </button>
        </Hint>
        <Hint label="Skip forward 5s" keys={['→']} enabled={hints}>
          <button
            type="button"
            aria-label="Skip forward 5 seconds"
            aria-keyshortcuts={hints ? 'ArrowRight' : undefined}
            title={hints ? undefined : 'Skip forward 5s'}
            onClick={() => onSkip(SKIP_SECONDS)}
            className="rounded-lg p-1.5 text-text-muted hover:bg-glass"
          >
            <SkipForwardIcon className="h-5 w-5" />
          </button>
        </Hint>
        <Select
          aria-label="Playback speed"
          value={String(speed)}
          onValueChange={(value) => onSpeedChange(Number(value))}
          options={SPEED_SELECT_OPTIONS}
          className="px-2 py-1 text-small font-semibold"
        />
        {onShowShortcuts && (
          <Hint label="Keyboard shortcuts" keys={['?']} enabled>
            <button
              type="button"
              aria-label="Keyboard shortcuts"
              aria-keyshortcuts="?"
              onClick={onShowShortcuts}
              className="rounded-lg p-1.5 text-text-muted hover:bg-glass"
            >
              <KeyboardIcon className="h-5 w-5" />
            </button>
          </Hint>
        )}
      </div>
      <div className="flex justify-between font-mono text-small text-text-muted">
        <span>{formatTime(currentTime)}</span>
        <span>{formatTime(duration)}</span>
      </div>
    </div>
  )
}
