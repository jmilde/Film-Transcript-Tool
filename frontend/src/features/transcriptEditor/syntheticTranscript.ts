import type { Transcript } from '../../api/hooks/useTranscripts'

const WORDS =
  'so I think the important thing here is that we keep the story moving and let the people speak for themselves without rushing them'.split(
    ' ',
  )

/**
 * A synthetic transcript of `tokenCount` words for performance trials: a word
 * every 0.4s, a new utterance (segment) every ~6 words like Deepgram's, a user
 * paragraph break every ~80 words, and a speaker change every ~300.
 */
export function makeSyntheticTranscript(tokenCount: number): Transcript {
  const segments: Transcript['segments'] = []
  for (let i = 0; i < tokenCount; i++) {
    if (i % 6 === 0) {
      const speaker = Math.floor(i / 300) % 3
      segments.push({
        id: `seg-${i}`,
        speaker_id: `spk-${speaker}`,
        starts_paragraph: i > 0 && i % 300 !== 0 && i % 78 === 0,
        tokens: [],
      })
    }
    const segment = segments[segments.length - 1]
    const word = WORDS[i % WORDS.length] + (i % 13 === 12 ? '.' : '')
    segment.tokens.push({
      id: `tok-${i}`,
      segment_id: segment.id,
      original_text: word,
      edited_text: null,
      text: word,
      start_time: i * 0.4,
      end_time: i * 0.4 + 0.35,
      timing_source: 'source',
      is_highlighted: false,
    })
  }
  return {
    id: 'synthetic',
    video_id: 'synthetic',
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments,
  }
}
