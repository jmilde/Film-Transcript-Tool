import { TextSelection } from '@tiptap/pm/state'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import { normalizeText } from './transcriptDoc'
import { REINDEX_META, STRUCTURE_META, wordRanges } from './transcriptExtensions'

/** Meta flags every local structural transaction carries: allowed to change
 * the paragraph count, re-index plugins, kept out of undo history (undoing it
 * locally would diverge from the server). */
function finish(tr: Transaction): Transaction {
  return tr.setMeta(STRUCTURE_META, true).setMeta(REINDEX_META, true).setMeta('addToHistory', false)
}

function paragraphOffset(doc: PMNode, index: number): number {
  let offset = 0
  for (let i = 0; i < index; i++) offset += doc.child(i).nodeSize
  return offset
}

/** First/last word ids and saved text for the paragraph at `index`. */
function boundsOf(doc: PMNode, index: number) {
  const from = paragraphOffset(doc, index)
  const node = doc.child(index)
  const words = wordRanges(doc).filter((w) => w.from > from && w.to < from + node.nodeSize)
  return {
    firstTokenId: words[0]?.id ?? null,
    lastTokenId: words[words.length - 1]?.id ?? null,
    savedText: normalizeText(node.textContent),
  }
}

/**
 * Splits the paragraph containing `wordFrom` so that word starts a new one —
 * the local mirror of a server-side paragraph break, applied after the server
 * confirmed it. Both halves were saved before the split, so their `savedText`
 * is just their own text. If the server split a segment, the moved words of
 * `segment.from` are re-tagged `segment.to`.
 */
export function splitParagraphAt(
  state: EditorState,
  wordFrom: number,
  newKey: string,
  segment?: { from: string; to: string },
): Transaction {
  const $pos = state.doc.resolve(wordFrom)
  const index = $pos.index(0)
  const paragraphStart = $pos.start(1)
  const before = state.doc.textBetween(paragraphStart, wordFrom)
  const spaces = before.length - before.trimEnd().length
  const splitAt = wordFrom - spaces
  const tr = state.tr.delete(splitAt, wordFrom)
  const node = state.doc.child(index)
  tr.split(splitAt, 1, [{ type: node.type, attrs: { ...node.attrs, key: newKey } }])

  tr.setNodeMarkup(paragraphOffset(tr.doc, index), undefined, {
    ...tr.doc.child(index).attrs,
    ...boundsOf(tr.doc, index),
  })
  tr.setNodeMarkup(paragraphOffset(tr.doc, index + 1), undefined, {
    ...tr.doc.child(index + 1).attrs,
    ...boundsOf(tr.doc, index + 1),
  })

  if (segment) {
    const start = paragraphOffset(tr.doc, index + 1)
    const end = start + tr.doc.child(index + 1).nodeSize
    const tokenType = state.schema.marks.token
    for (const word of wordRanges(tr.doc)) {
      if (word.from < start || word.to > end) continue
      if (word.segmentId !== segment.from) break
      const mark = tr.doc
        .resolve(word.from + 1)
        .marks()
        .find((m) => m.type === tokenType)
      if (!mark) continue
      tr.removeMark(word.from, word.to, tokenType)
      tr.addMark(word.from, word.to, tokenType.create({ ...mark.attrs, segmentId: segment.to }))
    }
  }

  tr.setSelection(TextSelection.create(tr.doc, paragraphOffset(tr.doc, index + 1) + 1))
  return finish(tr)
}

/**
 * Joins the paragraph at `secondIndex` onto the one before it, with a single
 * unmarked space between them; the cursor lands at the start of the joined
 * words. The merged paragraph keeps the first one's key and speaker.
 */
export function joinParagraphs(state: EditorState, secondIndex: number): Transaction {
  const boundary = paragraphOffset(state.doc, secondIndex)
  const tr = state.tr.join(boundary)
  const joinPoint = boundary - 1
  tr.insert(joinPoint, state.schema.text(' '))
  const index = secondIndex - 1
  tr.setNodeMarkup(paragraphOffset(tr.doc, index), undefined, {
    ...tr.doc.child(index).attrs,
    ...boundsOf(tr.doc, index),
  })
  tr.setSelection(TextSelection.create(tr.doc, joinPoint + 1))
  return finish(tr)
}
