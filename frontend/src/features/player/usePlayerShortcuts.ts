import { useEffect, useRef, type RefObject } from 'react'
import { SKIP_SECONDS } from './PlayerControls'
import { FINE_SKIP_SECONDS, isTypingTarget, ownsKey } from './shortcuts'
import { SPEED_OPTIONS } from './usePlaybackSpeed'

interface PlayerShortcutHandlers {
  speed: number
  changeSpeed: (speed: number) => void
  onShowShortcuts: () => void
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
  handlers: PlayerShortcutHandlers,
) {
  // Read through a ref so the listener is attached once, yet always sees the
  // current speed and callbacks.
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers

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
      const { speed, changeSpeed, onShowShortcuts } = handlersRef.current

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
          if (el.paused) {
            void el.play()
          } else {
            // Repeated L ramps the speed up, capped at the fastest option.
            const faster = SPEED_OPTIONS.find((s) => s > speed)
            if (faster !== undefined) changeSpeed(faster)
          }
          break
        case 'j':
          skip(el, -SKIP_SECONDS)
          break
        case '?':
          onShowShortcuts()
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
