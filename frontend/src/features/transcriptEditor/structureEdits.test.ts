import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { Node as PMNode } from '@tiptap/pm/model'
import {
  joinParagraphs,
  setBlockSpeaker,
  setRangeSpeaker,
  splitParagraphAt,
} from './structureEdits'
import { transcriptExtensions, wordRanges } from './transcriptExtensions'
import { transcriptToDoc } from './transcriptDoc'
import type { Transcript } from '../../api/hooks/useTranscripts'

const schema = getSchema(
  transcriptExtensions({ current: { onEnter: () => {}, onJoin: () => {}, onSave: () => {} } }),
)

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

/** Segments as `[id, speaker, startsParagraph, ...words]`. */
type Seg = [string, string, boolean, ...string[]]

function stateOf(segments: Seg[]) {
  const transcript: Transcript = {
    id: 't',
    video_id: 'v',
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments: segments.map(([id, speaker, flag, ...words]) => ({
      id,
      speaker_id: speaker,
      starts_paragraph: flag,
      tokens: words.map((w) => token(w, id)),
    })),
  }
  return EditorState.create({ doc: PMNode.fromJSON(schema, transcriptToDoc(transcript)) })
}

/** Paragraphs as `speaker[!]: text` (`!` = starts with a user break). */
function shape(state: EditorState): string[] {
  const out: string[] = []
  state.doc.forEach((node) =>
    out.push(`${node.attrs.speakerId}${node.attrs.userBreak ? '!' : ''}: ${node.textContent}`),
  )
  return out
}

function boundsOk(state: EditorState) {
  state.doc.forEach((node, offset) => {
    const words = wordRanges(state.doc).filter(
      (w) => w.from > offset && w.to < offset + node.nodeSize,
    )
    expect(node.attrs.firstTokenId).toBe(words[0].id)
    expect(node.attrs.lastTokenId).toBe(words[words.length - 1].id)
    expect(node.attrs.savedText).toBe(node.textContent)
  })
}

describe('splitParagraphAt (Enter)', () => {
  it('starts a user-break paragraph at the word and re-tags a split segment', () => {
    const state = stateOf([['s1', 'a', false, 'alpha', 'beta', 'gamma', 'delta']])

    const next = state.apply(splitParagraphAt(state, 'gamma', 'k', { from: 's1', to: 's2' })!)

    expect(shape(next)).toEqual(['a: alpha beta', 'a!: gamma delta'])
    expect(wordRanges(next.doc).map((w) => w.segmentId)).toEqual(['s1', 's1', 's2', 's2'])
    expect(next.selection.$from.index(0)).toBe(1)
    expect(next.selection.$from.parentOffset).toBe(0)
    boundsOk(next)
  })
})

describe('joinParagraphs', () => {
  it('removes a same-speaker break', () => {
    const state = stateOf([
      ['s1', 'a', false, 'one', 'two'],
      ['s2', 'a', true, 'three'],
    ])

    const next = state.apply(joinParagraphs(state, 1))

    expect(shape(next)).toEqual(['a: one two three'])
    const words = wordRanges(next.doc)
    expect(next.doc.textBetween(words[1].to, words[2].from)).toBe(' ') // unmarked space
    expect(next.selection.from).toBe(words[2].from)
    boundsOk(next)
  })

  it('across speakers credits the words to the first speaker and pulls in what now continues it', () => {
    const state = stateOf([
      ['s1', 'a', false, 'one'],
      ['s2', 'b', false, 'two'],
      ['s3', 'a', false, 'three'], // a again, no user break
      ['s4', 'a', true, 'four'], // a with a user break: stays separate
    ])

    const next = state.apply(joinParagraphs(state, 1))

    expect(shape(next)).toEqual(['a: one two three', 'a!: four'])
    boundsOk(next)
  })

  it('is the inverse of a split', () => {
    const state = stateOf([['s1', 'a', false, 'alpha', 'beta', 'gamma']])
    const split = state.apply(splitParagraphAt(state, 'beta', 'k')!)

    expect(shape(split.apply(joinParagraphs(split, 1)))).toEqual(['a: alpha beta gamma'])
  })
})

describe('setBlockSpeaker', () => {
  it('merges with a neighbour of the new speaker unless a user break separates them', () => {
    const state = stateOf([
      ['s1', 'a', false, 'one'],
      ['s2', 'b', false, 'two'],
      ['s3', 'b', true, 'three'],
      ['s4', 'c', false, 'four'],
    ])

    // Block "b" (paragraphs 1-2) becomes "a": joins paragraph 0; the user
    // break before "three" survives.
    const next = state.apply(setBlockSpeaker(state, 1, 2, 'a'))

    expect(shape(next)).toEqual(['a: one two', 'a!: three', 'c: four'])
    boundsOk(next)
  })
})

describe('setRangeSpeaker', () => {
  it('cuts a mid-paragraph range out into its own speaker block', () => {
    const state = stateOf([['s1', 'a', false, 'one', 'two', 'three', 'four']])

    const next = state.apply(
      setRangeSpeaker(
        state,
        { startTokenId: 'two', endTokenId: 'three', afterTokenId: 'four' },
        'b',
        [
          { atTokenId: 'two', from: 's1', to: 's2' },
          { atTokenId: 'four', from: 's2', to: 's3' },
        ],
        ['k1', 'k2'],
      )!,
    )

    expect(shape(next)).toEqual(['a: one', 'b: two three', 'a: four'])
    expect(wordRanges(next.doc).map((w) => w.segmentId)).toEqual(['s1', 's2', 's2', 's3'])
    boundsOk(next)
  })

  it('giving a range its neighbour’s speaker merges it into that paragraph', () => {
    const state = stateOf([
      ['s1', 'a', false, 'one'],
      ['s2', 'b', false, 'two', 'three'],
    ])

    // "two" (start of b's paragraph, whole segment start) goes to a.
    const next = state.apply(
      setRangeSpeaker(
        state,
        { startTokenId: 'two', endTokenId: 'two', afterTokenId: 'three' },
        'a',
        [{ atTokenId: 'three', from: 's2', to: 's3' }],
        ['k1', 'k2'],
      )!,
    )

    expect(shape(next)).toEqual(['a: one two', 'b: three'])
    boundsOk(next)
  })
})
