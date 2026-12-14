import { useEffect, useRef, type RefObject } from 'react'
import { SKIP_SECONDS } from './PlayerControls'
import { FINE_SKIP_SECONDS, isTypingTarget, ownsKey } from '../shortcuts/shortcuts'
import { SPEED_OPTIONS } from './usePlaybackSpeed'

interface PlayerSpeed {
  speed: number
  changeSpeed: (speed: number) => void
}

/** The next speed option above (`+1`) or below (`-1`) `speed`, if any. */
function stepSpeed(speed: number, direction: 1 | -1): number | undefined {
  return direction === 1
    ? SPEED_OPTIONS.find((s) => s > speed)
    : [...SPEED_OPTIONS].reverse().find((s) => s < speed)
}

/**
 * Document-level playback shortcuts for the workspace's main player (see
 * `SHORTCUT_GROUPS` for the user-facing list). Deliberately not wired into
 * `ClipPreviewPlayer`, so a document's clip preview doesn't fight the main
 * player for the same keys.
 *
 * Shortcuts never fire while typing in a field, nor with ⌘/Ctrl/Alt held (so
 * browser and transcript ⌘-shortcuts pass through). Space also yields to a
 * focused button, and Space and the arrows to a focused select/menu.
 */
export function usePlayerShortcuts(
  videoRef: RefObject<HTMLVideoElement | null>,
  playerSpeed: PlayerSpeed,
) {
  // Read through a ref so the listener is attached once, yet always sees the
  // current speed.
  const speedRef = useRef(playerSpeed)
  speedRef.current = playerSpeed

  useEffect(() => {
    function skip(el: HTMLVideoElement, seconds: number) {
      const max = Number.isFinite(el.duration) ? el.duration : Infinity
      el.currentTime = Math.min(Math.max(el.currentTime + seconds, 0), max)
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (isTypingTarget(e.target)) return
      const el = videoRef.current
      if (!el) return
      const { speed, changeSpeed } = speedRef.current
      const changeSpeedBy = (direction: 1 | -1) => {
        const next = stepSpeed(speed, direction)
        if (next !== undefined) changeSpeed(next)
      }

      if (e.code === 'Space' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (ownsKey(e.target, e.code === 'Space' ? 'space' : 'arrow')) return
        e.preventDefault()
        if (e.code === 'Space') {
          if (el.paused) void el.play()
          else el.pause()
        } else {
          const step = e.shiftKey ? FINE_SKIP_SECONDS : SKIP_SECONDS
          skip(el, e.key === 'ArrowLeft' ? -step : step)
        }
        return
      }

      switch (e.key.toLowerCase()) {
        case 'k':
          el.pause()
          break
        case 'l':
          if (e.shiftKey) changeSpeedBy(1)
          else if (el.paused) void el.play()
          // Repeated L ramps the speed up, capped at the fastest option.
          else changeSpeedBy(1)
          break
        case 'j':
          if (e.shiftKey) changeSpeedBy(-1)
          // The NLE "opposite key brakes" convention: J slows a fast shuttle
          // back towards 1×, and only skips back once at normal speed.
          else if (!el.paused && speed > 1) changeSpeedBy(-1)
          else skip(el, -SKIP_SECONDS)
          break
        default:
          return
      }
      e.preventDefault()
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [videoRef])
}
