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
import {
  patchSegment,
  patchTokens,
  replaceTokenRange,
  splitSegmentAt,
  type SegmentFields,
} from './transcriptCache'
import { reassignRangeSpeaker } from '../../api/hooks/useTranscripts'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'

const schema = getSchema(
  transcriptExtensions({ current: { onEnter: () => {}, onJoin: () => {}, onSave: () => {} } }),
)

function token(id: string, segmentId: string, extra: Partial<Token> = {}): Token {
  return {
    id,
    segment_id: segmentId,
    original_text: id,
    edited_text: null,
    text: id,
    start_time: 0,
    end_time: 1,
    timing_source: 'source',
    is_highlighted: false,
    ...extra,
  }
}

/** Segments as `[id, speaker, startsParagraph, ...words]`. */
type Seg = [string, string, boolean, ...string[]]

function transcriptOf(segments: Seg[]): Transcript {
  return {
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
}

function stateOf(transcript: Transcript) {
  return EditorState.create({ doc: PMNode.fromJSON(schema, transcriptToDoc(transcript)) })
}

/** Everything a document built from the cache must agree on with the live
 * one: paragraphs (speaker, user break, bounds, saved text) and each word's
 * token link. Leaves out the client-side paragraph `key`. */
function docShape(doc: PMNode) {
  const paragraphs: unknown[] = []
  doc.forEach((node, offset) => {
    const { speakerId, userBreak, firstTokenId, lastTokenId, savedText } = node.attrs
    const words = wordRanges(doc)
      .filter((w) => w.from > offset && w.to < offset + node.nodeSize)
      .map((w) => {
        const mark = doc.nodeAt(w.from)!.marks.find((m) => m.type.name === 'token')!
        return [w.id, w.segmentId, mark.attrs.highlighted, doc.textBetween(w.from, w.to)]
      })
    paragraphs.push({ speakerId, userBreak, firstTokenId, lastTokenId, savedText, words })
  })
  return paragraphs
}

/** The cache, rebuilt as the editor would on a remount, matches `live`. */
function expectRoundTrip(cache: Transcript | null, live: EditorState) {
  expect(cache).not.toBeNull()
  expect(docShape(stateOf(cache!).doc)).toEqual(docShape(live.doc))
}

describe('patchTokens (highlight)', () => {
  it("swaps in the server's copy of a token", () => {
    const t = transcriptOf([['s1', 'a', false, 'one', 'two']])
    const next = patchTokens(t, [token('two', 's1', { is_highlighted: true })])
    expect(next!.segments[0].tokens.map((x) => x.is_highlighted)).toEqual([false, true])
  })

  it('reports a token the cache does not have', () => {
    const t = transcriptOf([['s1', 'a', false, 'one']])
    expect(patchTokens(t, [token('gone', 's1')])).toBeNull()
  })
})

describe('replaceTokenRange (text save)', () => {
  const t = transcriptOf([
    ['s1', 'a', false, 'one', 'two'],
    ['s2', 'a', false, 'three', 'four'],
  ])

  it('edits in place (same word count)', () => {
    const next = replaceTokenRange(t, 'two', 'three', [
      token('two', 's1', { text: 'TWO', edited_text: 'TWO' }),
      token('three', 's2'),
    ])
    expect(next!.segments.map((s) => s.tokens.map((x) => x.text))).toEqual([
      ['one', 'TWO'],
      ['three', 'four'],
    ])
  })

  it('inserts new tokens into the segment the server gave them', () => {
    const next = replaceTokenRange(t, 'one', 'two', [
      token('one', 's1'),
      token('new', 's1'),
      token('two', 's1'),
    ])
    expect(next!.segments[0].tokens.map((x) => x.id)).toEqual(['one', 'new', 'two'])
    expect(next!.segments[1].tokens.map((x) => x.id)).toEqual(['three', 'four'])
  })

  it('drops deleted words and keeps an emptied segment, as the server does', () => {
    const next = replaceTokenRange(t, 'three', 'four', [])
    expect(next!.segments.map((s) => s.tokens.map((x) => x.id))).toEqual([['one', 'two'], []])
  })

  it('reports a range the cache does not have', () => {
    expect(replaceTokenRange(t, 'missing', 'four', [])).toBeNull()
    expect(replaceTokenRange(t, 'one', 'two', [token('x', 'unknown-seg')])).toBeNull()
  })
})

/** Server responses for split/update, applied to a cache copy as the write
 * hook does — so the real `reassignRangeSpeaker` can drive them. */
function fakeServer(initial: Transcript) {
  let cache: Transcript | null = initial
  let nextId = 0
  const fields = (id: string): SegmentFields => {
    const s = cache!.segments.find((x) => x.id === id)!
    return { id, speaker_id: s.speaker_id, starts_paragraph: s.starts_paragraph }
  }
  return {
    get cache() {
      return cache
    },
    api: {
      split: async (segmentId: string, tokenId: string, startsParagraph = false) => {
        const head = fields(segmentId)
        const tail = {
          id: `new${++nextId}`,
          speaker_id: head.speaker_id,
          starts_paragraph: startsParagraph,
        }
        cache = cache && splitSegmentAt(cache, head, tail, tokenId)
        return [head, tail]
      },
      update: async (
        segmentId: string,
        body: { speaker_id?: string | null; starts_paragraph?: boolean },
      ) => {
        const segment = { ...fields(segmentId), ...body }
        cache = cache && patchSegment(cache, segment)
        return segment
      },
    },
  }
}

describe('structure patches match the editor’s local mirror', () => {
  it('Enter inside a segment (split)', async () => {
    const t = transcriptOf([['s1', 'a', false, 'alpha', 'beta', 'gamma']])
    const server = fakeServer(t)
    const [, tail] = await server.api.split('s1', 'beta', true)
    const state = stateOf(t)
    const live = state.apply(splitParagraphAt(state, 'beta', 'k', { from: 's1', to: tail.id })!)
    expectRoundTrip(server.cache, live)
  })

  it('Enter at a segment boundary (paragraph flag)', async () => {
    const t = transcriptOf([
      ['s1', 'a', false, 'alpha'],
      ['s2', 'a', false, 'beta'],
    ])
    const server = fakeServer(t)
    await server.api.update('s2', { starts_paragraph: true })
    const state = stateOf(t)
    expectRoundTrip(server.cache, state.apply(splitParagraphAt(state, 'beta', 'k')!))
  })

  it('joining paragraphs of one speaker', async () => {
    const t = transcriptOf([
      ['s1', 'a', false, 'alpha'],
      ['s2', 'a', true, 'beta'],
    ])
    const server = fakeServer(t)
    await server.api.update('s2', { starts_paragraph: false })
    const state = stateOf(t)
    expectRoundTrip(server.cache, state.apply(joinParagraphs(state, 1)))
  })

  it('joining across speakers (the second takes the first speaker)', async () => {
    const t = transcriptOf([
      ['s1', 'a', false, 'alpha'],
      ['s2', 'b', false, 'beta'],
      ['s3', 'b', false, 'gamma'],
    ])
    const server = fakeServer(t)
    for (const id of ['s2', 's3'])
      await server.api.update(id, { speaker_id: 'a', starts_paragraph: false })
    const state = stateOf(t)
    expectRoundTrip(server.cache, state.apply(joinParagraphs(state, 1)))
  })

  it('changing a block’s speaker', async () => {
    const t = transcriptOf([
      ['s1', 'a', false, 'alpha'],
      ['s2', 'b', false, 'beta'],
      ['s3', 'b', true, 'gamma'],
      ['s4', 'a', false, 'delta'],
    ])
    const server = fakeServer(t)
    for (const id of ['s2', 's3']) await server.api.update(id, { speaker_id: 'a' })
    const state = stateOf(t)
    expectRoundTrip(server.cache, state.apply(setBlockSpeaker(state, 1, 2, 'a')))
  })

  it('changing the speaker of a range inside a paragraph', async () => {
    const t = transcriptOf([
      ['s1', 'a', false, 'one', 'two'],
      ['s2', 'a', false, 'three', 'four'],
    ])
    const server = fakeServer(t)
    const state = stateOf(t)
    const range = { startTokenId: 'two', endTokenId: 'three', speakerId: 'b' }
    const splits = await reassignRangeSpeaker(layoutOf(t), range, server.api)
    const live = state.apply(
      setRangeSpeaker(state, { ...range, afterTokenId: 'four' }, 'b', splits, ['k1', 'k2'])!,
    )
    expectRoundTrip(server.cache, live)
  })
})

function layoutOf(t: Transcript) {
  return {
    segments: t.segments.map((s) => ({ id: s.id, tokens: s.tokens.map((x) => ({ id: x.id })) })),
  }
}
