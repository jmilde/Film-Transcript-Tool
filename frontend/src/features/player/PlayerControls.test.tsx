import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { PlayerControls } from './PlayerControls'

const baseProps = {
  currentTime: 0,
  duration: 10,
  playing: false,
  speed: 1,
  onTogglePlay: () => {},
  onSkip: () => {},
  onSpeedChange: () => {},
}

describe('PlayerControls', () => {
  it('shows the shortcut key in a tooltip when shortcuts are live', async () => {
    render(<PlayerControls {...baseProps} shortcutHints />)

    await userEvent.hover(screen.getByRole('button', { name: 'Skip back 5 seconds' }))

    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent('Skip back 5s')
    expect(tooltip).toHaveTextContent('J')
  })

  it('keeps plain titles without live shortcuts', () => {
    render(<PlayerControls {...baseProps} />)

    expect(screen.getByRole('button', { name: 'Play' })).toHaveAttribute('title', 'Play')
  })
})
