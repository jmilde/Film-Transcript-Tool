import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Kbd } from './Kbd'

describe('Kbd', () => {
  it('renders the key as a semantic <kbd>', () => {
    render(<Kbd>J</Kbd>)

    const key = screen.getByText('J')
    expect(key.tagName).toBe('KBD')
    expect(key).toHaveClass('font-mono')
  })
})
