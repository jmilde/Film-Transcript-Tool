import { TextSelection } from '@tiptap/pm/state'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import { normalizeText } from './transcriptDoc'
import { REINDEX_META, STRUCTURE_META, wordRanges } from './transcriptExtensions'

/**
 * Local mirrors of server-side structural edits, applied after the server
 * confirmed them. The document follows the same rule `paragraphsOf` builds it
 * with — a paragraph starts at a speaker change or at a user break
 * (`userBreak`) — so every structural edit is: split where the server split,
 * set speakers/breaks, then `normalize` joins neighbours the rule says are one
 * paragraph. Paragraphs touched here were saved first, so their `savedText` is
 * just their own text.
 */

/** Meta flags every local structural transaction carries: allowed to change
 * the paragraph count, re-index plugins, kept out of undo history (undoing it
 * locally would diverge from the server). */
export function finish(tr: Transaction): Transaction {
  return tr.setMeta(STRUCTURE_META, true).setMeta(REINDEX_META, true).setMeta('addToHistory', false)
}

export function paragraphOffset(doc: PMNode, index: number): number {
  let offset = 0
  for (let i = 0; i < index; i++) offset += doc.child(i).nodeSize
  return offset
}

/** Index of the paragraph containing the word `tokenId`, or -1. */
export function paragraphIndexOf(doc: PMNode, tokenId: string): number {
  const word = wordRanges(doc).find((w) => w.id === tokenId)
  return word ? doc.resolve(word.from).index(0) : -1
}

function refreshBounds(tr: Transaction, index: number) {
  const from = paragraphOffset(tr.doc, index)
  const node = tr.doc.child(index)
  const words = wordRanges(tr.doc).filter((w) => w.from > from && w.to < from + node.nodeSize)
  tr.setNodeMarkup(from, undefined, {
    ...node.attrs,
    firstTokenId: words[0]?.id ?? null,
    lastTokenId: words[words.length - 1]?.id ?? null,
    savedText: normalizeText(node.textContent),
  })
}

function setAttrs(tr: Transaction, index: number, attrs: Record<string, unknown>) {
  const from = paragraphOffset(tr.doc, index)
  tr.setNodeMarkup(from, undefined, { ...tr.doc.child(index).attrs, ...attrs })
}

export function setSpeaker(tr: Transaction, index: number, speakerId: string | null) {
  setAttrs(tr, index, { speakerId })
}

export function setUserBreak(tr: Transaction, index: number, userBreak: boolean) {
  setAttrs(tr, index, { userBreak })
}

/** After a server segment split at `fromTokenId`: that word and the following
 * words still tagged `segment.from` now belong to `segment.to`. */
export function retagSegment(
  tr: Transaction,
  fromTokenId: string,
  segment: { from: string; to: string },
) {
  const tokenType = tr.doc.type.schema.marks.token
  const words = wordRanges(tr.doc)
  const start = words.findIndex((w) => w.id === fromTokenId)
  if (start < 0) return
  for (const word of words.slice(start)) {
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

/**
 * Splits the paragraph so the word `tokenId` starts a new one (with `key` and
 * `userBreak`), unless it already starts its paragraph. Returns the index of
 * the paragraph that now starts with that word, or -1 if it isn't in the doc.
 */
export function splitBefore(
  tr: Transaction,
  tokenId: string,
  key: string,
  userBreak: boolean,
): number {
  const word = wordRanges(tr.doc).find((w) => w.id === tokenId)
  if (!word) return -1
  const $pos = tr.doc.resolve(word.from)
  const index = $pos.index(0)
  const paragraphStart = $pos.start(1)
  const before = tr.doc.textBetween(paragraphStart, word.from)
  if (before.trim() === '') return index
  const splitAt = word.from - (before.length - before.trimEnd().length)
  const node = tr.doc.child(index)
  tr.delete(splitAt, word.from)
  tr.split(splitAt, 1, [{ type: node.type, attrs: { ...node.attrs, key, userBreak } }])
  refreshBounds(tr, index)
  refreshBounds(tr, index + 1)
  return index + 1
}

/** Joins the paragraph at `secondIndex` onto the previous one with a single
 * unmarked space; the merged paragraph keeps the first one's attrs. Returns
 * the position where the joined words start. */
export function joinAt(tr: Transaction, secondIndex: number): number {
  const boundary = paragraphOffset(tr.doc, secondIndex)
  tr.join(boundary)
  const joinPoint = boundary - 1
  tr.insert(joinPoint, tr.doc.type.schema.text(' '))
  refreshBounds(tr, secondIndex - 1)
  return joinPoint + 1
}

/** Joins every paragraph that continues its predecessor's speaker without a
 * user break — what a fresh load of the server's data would show. */
export function normalize(tr: Transaction) {
  for (let i = tr.doc.childCount - 1; i >= 1; i--) {
    const previous = tr.doc.child(i - 1)
    const node = tr.doc.child(i)
    if (previous.attrs.speakerId === node.attrs.speakerId && !node.attrs.userBreak) joinAt(tr, i)
  }
}

/** Enter: `tokenId` starts a new paragraph after a user break; the cursor goes
 * to its start. `segment` is the server's segment split, if one happened. */
export function splitParagraphAt(
  state: EditorState,
  tokenId: string,
  newKey: string,
  segment?: { from: string; to: string },
): Transaction | null {
  const tr = state.tr
  if (segment) retagSegment(tr, tokenId, segment)
  const index = splitBefore(tr, tokenId, newKey, true)
  if (index < 0) return null
  setUserBreak(tr, index, true)
  tr.setSelection(TextSelection.create(tr.doc, paragraphOffset(tr.doc, index) + 1))
  return finish(tr)
}

/** Joining the paragraph at `secondIndex` onto the previous one: the second
 * loses its break and takes the first one's speaker (the server credits its
 * words to that speaker), then neighbours are normalized — so a join across
 * speakers can also pull in a following paragraph of the first speaker. The
 * cursor lands where the joined words start. */
export function joinParagraphs(state: EditorState, secondIndex: number): Transaction {
  const tr = state.tr
  const joinedFirstWord = wordRanges(tr.doc).find(
    (w) => w.from > paragraphOffset(tr.doc, secondIndex),
  )?.id
  setUserBreak(tr, secondIndex, false)
  setSpeaker(tr, secondIndex, tr.doc.child(secondIndex - 1).attrs.speakerId as string | null)
  normalize(tr)
  const target = joinedFirstWord
    ? wordRanges(tr.doc).find((w) => w.id === joinedFirstWord)
    : undefined
  if (target) tr.setSelection(TextSelection.create(tr.doc, target.from))
  return finish(tr)
}

/** The block picker: paragraphs `from`..`to` (inclusive) take `speakerId`,
 * merging with neighbours of that speaker where no user break separates them. */
export function setBlockSpeaker(
  state: EditorState,
  from: number,
  to: number,
  speakerId: string | null,
): Transaction {
  const tr = state.tr
  for (let i = from; i <= to; i++) setSpeaker(tr, i, speakerId)
  normalize(tr)
  return finish(tr)
}

/**
 * A range speaker change: the server split segments at the range's edges
 * (`splits`, each at the token that now starts the new segment) and credited
 * the range to `speakerId`. Mirror it: re-tag the split segments, split
 * paragraphs at the range's edges, set the speaker on the paragraphs in
 * between, and normalize.
 */
export function setRangeSpeaker(
  state: EditorState,
  range: { startTokenId: string; endTokenId: string; afterTokenId: string | null },
  speakerId: string | null,
  splits: { atTokenId: string; from: string; to: string }[],
  keys: [string, string],
): Transaction | null {
  const tr = state.tr
  for (const split of splits) retagSegment(tr, split.atTokenId, split)
  const first = splitBefore(tr, range.startTokenId, keys[0], false)
  if (first < 0) return null
  if (range.afterTokenId) splitBefore(tr, range.afterTokenId, keys[1], false)
  const last = paragraphIndexOf(tr.doc, range.endTokenId)
  for (let i = first; i <= last; i++) setSpeaker(tr, i, speakerId)
  // Break flags stay as the server has them: splits made here carry none, and
  // a range starting at a paragraph keeps that paragraph's own flag.
  normalize(tr)
  return finish(tr)
}
