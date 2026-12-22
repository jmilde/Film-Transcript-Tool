import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import { Node as PMNode } from '@tiptap/pm/model'
import type { DecorationSet } from '@tiptap/pm/view'
import { highlightsKey, transcriptExtensions } from './transcriptExtensions'
import { transcriptToDoc } from './transcriptDoc'
import type { Transcript } from '../../api/hooks/useTranscripts'

const extensions = transcriptExtensions({
  current: { onEnter: () => {}, onJoin: () => {}, onSave: () => {} },
})
const schema = getSchema(extensions)

/** Paragraphs of words; a trailing `*` marks a highlighted word. */
function stateOf(paragraphs: string[][]) {
  const transcript: Transcript = {
    id: 't',
    video_id: 'v',
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments: paragraphs.map((words, p) => ({
      id: `s${p}`,
      speaker_id: 'a',
      starts_paragraph: p > 0,
      tokens: words.map((w, i) => ({
        id: `${p}-${i}`,
        segment_id: `s${p}`,
        original_text: w.replace('*', ''),
        edited_text: null,
        text: w.replace('*', ''),
        start_time: i,
        end_time: i + 1,
        timing_source: 'source' as const,
        is_highlighted: w.endsWith('*'),
      })),
    })),
  }
  const doc = PMNode.fromJSON(schema, transcriptToDoc(transcript))
  return EditorState.create({ doc, plugins: [highlightPlugin()] })
}

function highlightPlugin() {
  const ext = extensions.find((e) => e.name === 'highlights')!
  // The extension's plugin, built the way TipTap would.
  return (ext.config.addProseMirrorPlugins as () => never[]).call({})[0]
}

/** The highlighted text runs, as the user sees them. */
function bands(state: EditorState) {
  const set = highlightsKey.getState(state) as DecorationSet
  return set.find().map((d) => state.doc.textBetween(d.from, d.to))
}

describe('Highlights', () => {
  it('draws consecutive highlighted words as one band, spaces included', () => {
    expect(bands(stateOf([['one', 'two*', 'three*', 'four']]))).toEqual(['two three'])
  })

  it('breaks the band at an unhighlighted word and at a paragraph end', () => {
    expect(bands(stateOf([['a*', 'b', 'c*'], ['d*']]))).toEqual(['a', 'c', 'd'])
  })
})
