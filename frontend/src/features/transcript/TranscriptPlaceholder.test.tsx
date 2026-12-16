import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TranscriptPlaceholder } from './TranscriptPlaceholder'

describe('TranscriptPlaceholder', () => {
  it('shows an animated loading skeleton while loading', () => {
    render(<TranscriptPlaceholder isLoading />)

    expect(screen.getByRole('status', { name: 'Loading transcript' })).toBeInTheDocument()
    expect(screen.queryByText('No transcript available yet.')).not.toBeInTheDocument()
  })

  it('shows the empty state once loaded without a transcript', () => {
    render(<TranscriptPlaceholder isLoading={false} />)

    expect(screen.getByText('No transcript available yet.')).toBeInTheDocument()
  })
})
