import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { Node as PMNode } from '@tiptap/pm/model'
import { joinParagraphs, splitParagraphAt } from './structureEdits'
import { transcriptExtensions, wordRanges } from './transcriptExtensions'
import { transcriptToDoc } from './transcriptDoc'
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
    is_highlighted: false,
  }
}

const schema = getSchema(
  transcriptExtensions({
    current: { onEnter: () => {}, onJoin: () => {}, onSave: () => {} },
  }),
)

function stateOf(segments: Transcript['segments']) {
  const transcript: Transcript = {
    id: 't',
    video_id: 'v',
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments,
  }
  return EditorState.create({ doc: PMNode.fromJSON(schema, transcriptToDoc(transcript)) })
}

function paragraphs(state: EditorState) {
  const out: { text: string; attrs: Record<string, unknown> }[] = []
  state.doc.forEach((node) => out.push({ text: node.textContent, attrs: node.attrs }))
  return out
}

const ONE_SEGMENT = [
  {
    id: 's1',
    speaker_id: 'a',
    starts_paragraph: false,
    tokens: ['alpha', 'beta', 'gamma', 'delta'].map((w) => token(w, 's1')),
  },
]

describe('splitParagraphAt', () => {
  it('splits before the word, fixing bounds and saved text of both halves', () => {
    const state = stateOf(ONE_SEGMENT)
    const gamma = wordRanges(state.doc).find((w) => w.id === 'gamma')!

    const next = state.apply(
      splitParagraphAt(state, gamma.from, 'new-key', { from: 's1', to: 's2' }),
    )

    const [first, second] = paragraphs(next)
    expect(first.text).toBe('alpha beta')
    expect(first.attrs).toMatchObject({
      firstTokenId: 'alpha',
      lastTokenId: 'beta',
      savedText: 'alpha beta',
    })
    expect(second.text).toBe('gamma delta')
    expect(second.attrs).toMatchObject({
      key: 'new-key',
      speakerId: 'a',
      firstTokenId: 'gamma',
      lastTokenId: 'delta',
      savedText: 'gamma delta',
    })
    // The moved words now belong to the segment the server created.
    expect(wordRanges(next.doc).map((w) => w.segmentId)).toEqual(['s1', 's1', 's2', 's2'])
    // Cursor at the start of the new paragraph.
    expect(next.selection.$from.parentOffset).toBe(0)
    expect(next.selection.$from.index(0)).toBe(1)
  })

  it('leaves segment tags alone for a flag-only break', () => {
    const state = stateOf(ONE_SEGMENT)
    const beta = wordRanges(state.doc).find((w) => w.id === 'beta')!

    const next = state.apply(splitParagraphAt(state, beta.from, 'k'))

    expect(wordRanges(next.doc).every((w) => w.segmentId === 's1')).toBe(true)
  })
})

describe('joinParagraphs', () => {
  it('joins with one plain space and merges the bounds', () => {
    const state = stateOf([
      {
        id: 's1',
        speaker_id: 'a',
        starts_paragraph: false,
        tokens: [token('one', 's1'), token('two', 's1')],
      },
      { id: 's2', speaker_id: 'a', starts_paragraph: true, tokens: [token('three', 's2')] },
    ])

    const next = state.apply(joinParagraphs(state, 1))

    const [merged, ...rest] = paragraphs(next)
    expect(rest).toHaveLength(0)
    expect(merged.text).toBe('one two three')
    expect(merged.attrs).toMatchObject({
      firstTokenId: 'one',
      lastTokenId: 'three',
      savedText: 'one two three',
    })
    // The joining space carries no token mark.
    const words = wordRanges(next.doc)
    expect(words.map((w) => w.id)).toEqual(['one', 'two', 'three'])
    expect(next.doc.textBetween(words[1].to, words[2].from)).toBe(' ')
    expect(next.selection.from).toBe(words[2].from)
  })

  it('is the inverse of a split', () => {
    const state = stateOf(ONE_SEGMENT)
    const gamma = wordRanges(state.doc).find((w) => w.id === 'gamma')!
    const split = state.apply(splitParagraphAt(state, gamma.from, 'k'))

    const joined = split.apply(joinParagraphs(split, 1))

    expect(paragraphs(joined).map((p) => p.text)).toEqual(['alpha beta gamma delta'])
  })
})
