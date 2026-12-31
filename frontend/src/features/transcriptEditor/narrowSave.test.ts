import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { Node as PMNode } from '@tiptap/pm/model'
import { transcriptExtensions } from './transcriptExtensions'
import { transcriptToDoc } from './transcriptDoc'
import { commonEnds, locateStretch, narrowRange, paragraphWords } from './narrowSave'
import type { ParagraphWord } from './narrowSave'
import type { Transcript } from '../../api/hooks/useTranscripts'

const schema = getSchema(
  transcriptExtensions({ current: { onEnter: () => {}, onJoin: () => {}, onSave: () => {} } }),
)

/** One paragraph; a trailing `~` marks a word with estimated timing. Token
 * ids are the words' indices as strings. */
function paragraph(words: string[]): PMNode {
  const transcript: Transcript = {
    id: 't',
    video_id: 'v',
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments: [
      {
        id: 's',
        speaker_id: 'a',
        starts_paragraph: false,
        tokens: words.map((w, i) => ({
          id: String(i),
          segment_id: 's',
          original_text: w.replace('~', ''),
          edited_text: null,
          text: w.replace('~', ''),
          start_time: i,
          end_time: i + 1,
          timing_source: w.endsWith('~') ? ('estimated' as const) : ('source' as const),
          is_highlighted: false,
        })),
      },
    ],
  }
  return PMNode.fromJSON(schema, transcriptToDoc(transcript)).child(0)
}

/** Types `text` at character `at` of the paragraph, the way an editor would
 * (an inclusive mark spills onto text typed right after its word). */
function typed(node: PMNode, at: number, text: string): PMNode {
  const doc = schema.nodes.doc.create(null, node)
  const state = EditorState.create({ doc, schema })
  const pos = 1 + at
  const marks = state.doc.resolve(pos).marks()
  const tr = state.tr.insert(pos, schema.text(text, marks))
  return tr.doc.child(0)
}

const BOUNDS = { firstTokenId: 'first', lastTokenId: 'last' }

describe('paragraphWords', () => {
  it('gives each word its token, only when the mark covers exactly that word', () => {
    const node = paragraph(['uno', 'dos', 'tres'])
    expect(paragraphWords(node).map((w) => [w.text, w.tokenId])).toEqual([
      ['uno', '0'],
      ['dos', '1'],
      ['tres', '2'],
    ])
    // " cuatro" typed right after "dos" falls under dos's mark: neither word
    // can name a token any more.
    const spilled = paragraphWords(typed(node, 7, ' cuatro'))
    expect(spilled.map((w) => [w.text, w.tokenId])).toEqual([
      ['uno', '0'],
      ['dos', null],
      ['cuatro', null],
      ['tres', '2'],
    ])
  })
})

function words(spec: string): ParagraphWord[] {
  return spec.split(' ').map((w, i) => ({
    text: w.replace(/[~?]/g, ''),
    from: 0,
    to: 0,
    tokenId: w.includes('?') ? null : `t${i}`,
    estimated: w.includes('~'),
  }))
}

describe('narrowRange', () => {
  const saved = 'a b c d e f g'.split(' ')

  it('sends a changed word with one unchanged anchor on each side', () => {
    expect(narrowRange(words('a b c X e f g'), saved, BOUNDS)).toMatchObject({
      startTokenId: 't2',
      endTokenId: 't4',
      text: 'c X e',
      first: 2,
      last: 4,
      touchesStart: false,
      touchesEnd: false,
    })
  })

  it('anchors to the paragraph’s own edge tokens at its start and end', () => {
    expect(narrowRange(words('X b c d e f g'), saved, BOUNDS)).toMatchObject({
      startTokenId: 'first',
      endTokenId: 't1',
      text: 'X b',
      touchesStart: true,
      touchesEnd: false,
    })
    expect(narrowRange(words('a b c d e f g h'), saved, BOUNDS)).toMatchObject({
      startTokenId: 't6',
      endTokenId: 'last',
      text: 'g h',
      touchesStart: false,
      touchesEnd: true,
    })
  })

  it('covers deletions between the anchors', () => {
    expect(narrowRange(words('a b f g'), saved, BOUNDS)).toMatchObject({
      startTokenId: 't1',
      endTokenId: 't2',
      text: 'b f',
    })
  })

  it('takes in estimated words next to the change, up to real timing', () => {
    // "c" and "e" were typed earlier (estimated): the whole typed run goes
    // again, so the server spreads it as one run.
    expect(narrowRange(words('a b c~ X e~ f g'), saved, BOUNDS)).toMatchObject({
      startTokenId: 't1',
      endTokenId: 't5',
      text: 'b c X e f',
    })
  })

  it('steps past a word without an exact token to the next one', () => {
    // "c" kept typing after it under its mark: it can't name a token, so
    // the range reaches out to "b"; the server keeps c's token anyway.
    expect(narrowRange(words('a b c? X e f g'), saved, BOUNDS)).toMatchObject({
      startTokenId: 't1',
      endTokenId: 't4',
      text: 'b c X e',
    })
    // Past the paragraph's edge it uses the paragraph's own bound.
    expect(narrowRange(words('a? X c d e f g'), saved, BOUNDS)).toMatchObject({
      startTokenId: 'first',
      endTokenId: 't2',
      text: 'a X c',
      touchesStart: true,
    })
  })

  it('never lets the shared start and end overlap on repeated words', () => {
    expect(commonEnds('a b b c'.split(' '), 'a b c'.split(' '))).toEqual({ prefix: 2, suffix: 1 })
  })
})

describe('locateStretch', () => {
  const sent = 'a b c d e f'.split(' ')

  it('finds the stretch unmoved, or shifted by typing before it', () => {
    expect(locateStretch(sent, sent, 2, 3)).toBe(2)
    expect(locateStretch(sent, 'a b c d e f g h'.split(' '), 2, 3)).toBe(2)
    expect(locateStretch(sent, 'X Y a b c d e f'.split(' '), 2, 3)).toBe(4)
  })

  it('gives up when typing touched the stretch', () => {
    expect(locateStretch(sent, 'a b X d e f'.split(' '), 2, 3)).toBeNull()
  })
})
