import { describe, expect, it } from 'vitest'
import { speakerLabel } from './speakerLabel'

describe('speakerLabel', () => {
  it('prefers the user-given name', () => {
    expect(speakerLabel({ name: 'Anna', provider_identifier: 'speaker_0' })).toBe('Anna')
  })

  it('numbers unnamed speakers from their diarization id, 1-based', () => {
    expect(speakerLabel({ name: null, provider_identifier: 'speaker_0' })).toBe('Speaker 1')
    expect(speakerLabel({ name: null, provider_identifier: 'spk_2' })).toBe('Speaker 3')
  })

  it('falls back to a generic label without a numbered id', () => {
    expect(speakerLabel({ name: null, provider_identifier: null })).toBe('Unnamed speaker')
  })
})
