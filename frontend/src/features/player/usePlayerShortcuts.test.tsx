import { fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePlayerShortcuts } from './usePlayerShortcuts'

let play: ReturnType<typeof vi.spyOn>
let pause: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {})
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

function Harness({
  speed = 1,
  changeSpeed = () => {},
}: {
  speed?: number
  changeSpeed?: (speed: number) => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  usePlayerShortcuts(videoRef, { speed, changeSpeed })
  return (
    <>
      <video ref={videoRef} data-testid="video" />
      <input aria-label="field" />
      <button type="button">button</button>
    </>
  )
}

function video(): HTMLVideoElement {
  return screen.getByTestId('video') as HTMLVideoElement
}

/** jsdom videos are always `paused` with no duration; stub what a test needs. */
function stubPlayback(el: HTMLVideoElement, { paused }: { paused: boolean }) {
  Object.defineProperty(el, 'paused', { configurable: true, get: () => paused })
  Object.defineProperty(el, 'duration', { configurable: true, get: () => 100 })
}

describe('usePlayerShortcuts', () => {
  it('plays on L and pauses on K', () => {
    render(<Harness />)
    stubPlayback(video(), { paused: true })

    fireEvent.keyDown(document, { key: 'l' })
    fireEvent.keyDown(document, { key: 'k' })

    expect(play).toHaveBeenCalledTimes(1)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('steps the speed up when L is pressed while playing', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={1} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: false })

    fireEvent.keyDown(document, { key: 'l' })

    expect(changeSpeed).toHaveBeenCalledWith(1.25)
    expect(play).not.toHaveBeenCalled()
  })

  it('does not exceed the fastest speed', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={2} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: false })

    fireEvent.keyDown(document, { key: 'l' })

    expect(changeSpeed).not.toHaveBeenCalled()
  })

  it('skips back 5s on J and ←, forward on →, by 1s with Shift', () => {
    render(<Harness />)
    stubPlayback(video(), { paused: true })
    video().currentTime = 50

    fireEvent.keyDown(document, { key: 'j' })
    expect(video().currentTime).toBe(45)
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    expect(video().currentTime).toBe(40)
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(video().currentTime).toBe(45)
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    expect(video().currentTime).toBe(46)
  })

  it('clamps skipping back at the start', () => {
    render(<Harness />)
    stubPlayback(video(), { paused: true })
    video().currentTime = 2

    fireEvent.keyDown(document, { key: 'j' })

    expect(video().currentTime).toBe(0)
  })

  it('J brakes a fast shuttle instead of skipping', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={1.5} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: false })
    video().currentTime = 50

    fireEvent.keyDown(document, { key: 'j' })

    expect(changeSpeed).toHaveBeenCalledWith(1.25)
    expect(video().currentTime).toBe(50)
  })

  it('J skips back at 1× even while playing', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={1} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: false })
    video().currentTime = 50

    fireEvent.keyDown(document, { key: 'j' })

    expect(changeSpeed).not.toHaveBeenCalled()
    expect(video().currentTime).toBe(45)
  })

  it('J skips back when paused, whatever the speed', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={2} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: true })
    video().currentTime = 50

    fireEvent.keyDown(document, { key: 'j' })

    expect(changeSpeed).not.toHaveBeenCalled()
    expect(video().currentTime).toBe(45)
  })

  it('Shift+J slows down below 1×, Shift+L speeds up, even when paused', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={1} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: true })
    video().currentTime = 50

    fireEvent.keyDown(document, { key: 'J', shiftKey: true })
    expect(changeSpeed).toHaveBeenLastCalledWith(0.75)
    fireEvent.keyDown(document, { key: 'L', shiftKey: true })
    expect(changeSpeed).toHaveBeenLastCalledWith(1.25)
    expect(play).not.toHaveBeenCalled()
    expect(video().currentTime).toBe(50)
  })

  it('Shift+J stops at the slowest speed', () => {
    const changeSpeed = vi.fn()
    render(<Harness speed={0.5} changeSpeed={changeSpeed} />)
    stubPlayback(video(), { paused: true })

    fireEvent.keyDown(document, { key: 'J', shiftKey: true })

    expect(changeSpeed).not.toHaveBeenCalled()
  })

  it('ignores keys while typing in a field', () => {
    render(<Harness />)
    stubPlayback(video(), { paused: true })
    video().currentTime = 50
    const field = screen.getByLabelText('field')

    fireEvent.keyDown(field, { key: 'l' })
    fireEvent.keyDown(field, { key: 'j' })
    fireEvent.keyDown(field, { code: 'Space' })

    expect(play).not.toHaveBeenCalled()
    expect(video().currentTime).toBe(50)
  })

  it('leaves ⌘/Ctrl combinations to the browser and other shortcuts', () => {
    render(<Harness />)
    stubPlayback(video(), { paused: true })

    fireEvent.keyDown(document, { key: 'l', metaKey: true })
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })

    expect(play).not.toHaveBeenCalled()
    expect(pause).not.toHaveBeenCalled()
  })

  it('lets a focused button keep Space, but still skips on the arrows', () => {
    render(<Harness />)
    stubPlayback(video(), { paused: true })
    video().currentTime = 50
    const button = screen.getByRole('button', { name: 'button' })

    fireEvent.keyDown(button, { code: 'Space' })
    expect(play).not.toHaveBeenCalled()

    fireEvent.keyDown(button, { key: 'ArrowLeft' })
    expect(video().currentTime).toBe(45)
    fireEvent.keyDown(button, { key: 'l' })
    expect(play).toHaveBeenCalledTimes(1)
  })

  it('leaves the arrows to a focused select', () => {
    render(
      <>
        <Harness />
        <div role="combobox" tabIndex={0} aria-label="speed" aria-expanded="false" />
      </>,
    )
    stubPlayback(video(), { paused: true })
    video().currentTime = 50

    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowLeft' })

    expect(video().currentTime).toBe(50)
  })
})
