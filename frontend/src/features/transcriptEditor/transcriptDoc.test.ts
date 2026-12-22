import { describe, expect, it } from 'vitest'
import { normalizeText, paragraphsOf, transcriptToDoc } from './transcriptDoc'
import { makeSyntheticTranscript } from './syntheticTranscript'
import type { Transcript } from '../../api/hooks/useTranscripts'

function token(id: string, segmentId: string) {
  return {
    id,
    segment_id: segmentId,
    original_text: id,
    edited_text: null,
    text: id,
    start_time: 0,
    end_time: 1,
    timing_source: 'source' as const,
    is_highlighted: false,
  }
}

const TRANSCRIPT: Transcript = {
  id: 't',
  video_id: 'v',
  language: 'en',
  type: 'original',
  created_at: '2026-01-01T00:00:00Z',
  segments: [
    { id: 's1', speaker_id: 'a', starts_paragraph: false, tokens: [token('one', 's1')] },
    { id: 's2', speaker_id: 'a', starts_paragraph: false, tokens: [token('two', 's2')] },
    { id: 's3', speaker_id: 'a', starts_paragraph: true, tokens: [token('three', 's3')] },
    { id: 's4', speaker_id: 'b', starts_paragraph: false, tokens: [token('four', 's4')] },
  ],
}

describe('transcriptDoc', () => {
  it('breaks paragraphs at user breaks and speaker changes, not at plain segments', () => {
    expect(paragraphsOf(TRANSCRIPT).map((p) => p.tokens.map((t) => t.id))).toEqual([
      ['one', 'two'],
      ['three'],
      ['four'],
    ])
  })

  it('marks each word with its token and bounds each paragraph by token ids', () => {
    const doc = transcriptToDoc(TRANSCRIPT)
    const first = doc.content![0]
    expect(first.attrs).toMatchObject({
      speakerId: 'a',
      firstTokenId: 'one',
      lastTokenId: 'two',
      savedText: 'one two',
    })
    const mark = (id: string, segmentId: string) => [
      {
        type: 'token',
        attrs: { id, start: 0, end: 1, segmentId, highlighted: false, estimated: false },
      },
    ]
    expect(first.content).toEqual([
      { type: 'text', text: 'one', marks: mark('one', 's1') },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'two', marks: mark('two', 's2') },
    ])
  })

  it('normalizes whitespace the way the server splits words', () => {
    expect(normalizeText('  a  b\nc ')).toBe('a b c')
  })

  it('builds a synthetic transcript of the requested size', () => {
    const t = makeSyntheticTranscript(1000)
    expect(t.segments.flatMap((s) => s.tokens)).toHaveLength(1000)
  })
})
