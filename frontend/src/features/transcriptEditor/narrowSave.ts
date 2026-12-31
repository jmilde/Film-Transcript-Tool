import type { Node as PMNode } from '@tiptap/pm/model'

/**
 * Narrowing a paragraph's text save to the words that changed.
 *
 * A paragraph can be a whole single-speaker transcript (thousands of words),
 * and saving it whole sends and returns all of them on every save. Instead
 * the save covers only the changed stretch, bounded by one unchanged word on
 * each side (the anchors) whose token ids the server ranges between. The
 * editor sends the whole paragraph instead when its marks may be stale.
 */

/** A word of a paragraph, with its character span in the paragraph's text
 * and the token it carries — only if exactly that word carries it. */
export interface ParagraphWord {
  text: string
  from: number
  to: number
  /** The token id, if one token mark covers exactly this word (no more, no
   * less); `null` for typed words and words whose mark spilled over. */
  tokenId: string | null
  estimated: boolean
}

export function paragraphWords(node: PMNode): ParagraphWord[] {
  const text = node.textContent
  const ids: (string | null)[] = new Array<string | null>(text.length).fill(null)
  const estimated: boolean[] = new Array<boolean>(text.length).fill(false)
  node.forEach((child, offset) => {
    if (!child.isText) return
    const mark = child.marks.find((m) => m.type.name === 'token')
    if (!mark) return
    for (let i = 0; i < child.nodeSize; i++) {
      ids[offset + i] = mark.attrs.id as string
      estimated[offset + i] = Boolean(mark.attrs.estimated)
    }
  })
  const words: ParagraphWord[] = []
  for (const match of text.matchAll(/\S+/g)) {
    const from = match.index ?? 0
    const to = from + match[0].length
    const id = ids[from]
    let exact = id !== null && (from === 0 || ids[from - 1] !== id) && ids[to] !== id
    for (let i = from; exact && i < to; i++) if (ids[i] !== id) exact = false
    words.push({ text: match[0], from, to, tokenId: exact ? id : null, estimated: estimated[from] })
  }
  return words
}

/** Words two lists share at the start and (not overlapping it) at the end. */
export function commonEnds(a: string[], b: string[]): { prefix: number; suffix: number } {
  const max = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < max && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < max - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  return { prefix, suffix }
}

/** One text save: the token range it replaces and the words it sends, which
 * are the paragraph's current words `first`..`last` (inclusive). */
export interface SaveRange {
  startTokenId: string
  endTokenId: string
  text: string
  first: number
  last: number
  /** Whether the range starts / ends at the paragraph's edge, so the
   * paragraph's bounding token ids come from the response. */
  touchesStart: boolean
  touchesEnd: boolean
}

export function fullRange(
  words: ParagraphWord[],
  bounds: { firstTokenId: string; lastTokenId: string },
): SaveRange {
  return {
    startTokenId: bounds.firstTokenId,
    endTokenId: bounds.lastTokenId,
    text: words.map((w) => w.text).join(' '),
    first: 0,
    last: words.length - 1,
    touchesStart: true,
    touchesEnd: true,
  }
}

/**
 * The narrowest save that turns `saved` (the paragraph's words as the server
 * has them) into `words`: the changed stretch plus one unchanged anchor word
 * on each side. Anchors never come from another paragraph — at an edge the
 * range uses the paragraph's own bounding token. The range steps outward past
 * words that can't anchor it:
 * - estimated (typed) words, up to a word with real timing, so the server
 *   re-estimates a typed run as a whole instead of squeezing what's new;
 * - words no single token mark covers exactly — typically the word the user
 *   kept typing after, whose mark spilled onto the new text. They are
 *   unchanged text, so the server keeps their tokens, and the response's
 *   marks repair the spill.
 */
export function narrowRange(
  words: ParagraphWord[],
  saved: string[],
  bounds: { firstTokenId: string; lastTokenId: string },
): SaveRange {
  if (words.length === 0) return fullRange(words, bounds)
  const { prefix, suffix } = commonEnds(
    words.map((w) => w.text),
    saved,
  )
  const unusable = (w: ParagraphWord) => w.estimated || !w.tokenId
  let left = prefix - 1
  while (left >= 0 && unusable(words[left])) left--
  let right = words.length - suffix
  while (right < words.length && unusable(words[right])) right++
  const first = Math.max(left, 0)
  const last = Math.min(right, words.length - 1)
  return {
    startTokenId: left >= 0 ? words[left].tokenId! : bounds.firstTokenId,
    endTokenId: right < words.length ? words[right].tokenId! : bounds.lastTokenId,
    text: words
      .slice(first, last + 1)
      .map((w) => w.text)
      .join(' '),
    first,
    last,
    touchesStart: left < 0,
    touchesEnd: right >= words.length,
  }
}

/**
 * Where a sent stretch (`first`..`last` of `sent`) is in the paragraph's
 * `current` words, typed into meanwhile: the same place if every change is
 * after it, shifted if every change is before it, `null` if a change
 * touches it (its words can't be matched to the response's tokens).
 */
export function locateStretch(
  sent: string[],
  current: string[],
  first: number,
  last: number,
): number | null {
  const { prefix, suffix } = commonEnds(sent, current)
  if (prefix === sent.length && prefix === current.length) return first
  if (last < prefix) return first
  if (first >= sent.length - suffix) return first + (current.length - sent.length)
  return null
}
