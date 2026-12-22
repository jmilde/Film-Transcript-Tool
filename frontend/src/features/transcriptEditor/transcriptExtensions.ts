import { Extension, Mark, Node, mergeAttributes } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { formatTime } from '../player/format'

/** A paragraph of transcript: one speaker's contiguous words. Attrs are
 * bookkeeping for the save loop (see `transcriptDoc.paragraphAttrs`), never
 * rendered as text. */
export const TranscriptParagraph = Node.create({
  name: 'transcriptParagraph',
  group: 'block',
  content: 'text*',
  marks: 'token',
  addAttributes() {
    return {
      key: { default: null, rendered: false },
      speakerId: { default: null, rendered: false },
      userBreak: { default: false, rendered: false },
      firstTokenId: { default: null, rendered: false },
      lastTokenId: { default: null, rendered: false },
      savedText: { default: '', rendered: false },
    }
  },
  parseHTML: () => [{ tag: 'p[data-transcript-paragraph]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'p',
    mergeAttributes(HTMLAttributes, {
      'data-transcript-paragraph': '',
      class: 'leading-relaxed text-text pb-3',
    }),
    0,
  ],
})

/** A word's link to its server token: id, timing (and whether it is only
 * estimated, drawn as a dotted underline), segment, highlight flag.
 * Inclusive, so typing inside or at the end of a word stays under its mark —
 * the server re-diffs the paragraph on save anyway, so the mark only needs to
 * be close enough for playback highlighting and double-click-to-play. The
 * highlight flag isn't drawn here: `Highlights` draws runs of highlighted
 * words as one band, spaces included. */
export const TokenMark = Mark.create({
  name: 'token',
  inclusive: true,
  addAttributes() {
    return {
      id: { default: null, renderHTML: (a) => ({ 'data-token-id': a.id as string }) },
      start: { default: 0, renderHTML: () => ({}) },
      end: { default: 0, renderHTML: () => ({}) },
      segmentId: { default: null, renderHTML: () => ({}) },
      highlighted: { default: false, renderHTML: () => ({}) },
      estimated: {
        default: false,
        renderHTML: (a) =>
          a.estimated
            ? {
                'data-estimated': '',
                title: 'Estimated timing: set it with Alt+I / Alt+O at the playhead',
                class: 'underline decoration-dotted decoration-text-muted underline-offset-4',
              }
            : {},
      },
    }
  },
  parseHTML: () => [{ tag: 'span[data-token-id]' }],
  renderHTML: ({ HTMLAttributes }) => ['span', HTMLAttributes, 0],
})

export interface WordRange {
  id: string
  start: number
  end: number
  segmentId: string | null
  from: number
  to: number
}

/** Every token-marked word in document order. */
export function wordRanges(doc: PMNode): WordRange[] {
  const words: WordRange[] = []
  doc.descendants((node, pos) => {
    if (!node.isText) return
    const mark = node.marks.find((m) => m.type.name === 'token')
    if (!mark) return
    const last = words[words.length - 1]
    // Adjacent text nodes under the same mark (split by a decoration-free
    // edit) still form one word.
    if (last && last.id === mark.attrs.id && last.to === pos) {
      last.to = pos + node.nodeSize
      return
    }
    words.push({
      id: mark.attrs.id as string,
      start: mark.attrs.start as number,
      end: mark.attrs.end as number,
      segmentId: mark.attrs.segmentId as string | null,
      from: pos,
      to: pos + node.nodeSize,
    })
  })
  return words
}

/** Transactions that replace token marks or paragraphs wholesale (save
 * responses, structural reloads) carry this meta; plugins fully re-index on
 * them and only shift positions for ordinary typing. */
export const REINDEX_META = 'transcriptReindex'

function mapRanges(ranges: WordRange[], tr: Transaction): WordRange[] {
  return ranges.map((r) => ({
    ...r,
    from: tr.mapping.map(r.from, -1),
    to: tr.mapping.map(r.to, 1),
  }))
}

interface NowPlayingState {
  byTime: WordRange[]
  time: number
}

export const nowPlayingKey = new PluginKey<NowPlayingState>('nowPlaying')

/**
 * Highlights the word being spoken at the player's current time (pushed in via
 * `setMeta(nowPlayingKey, time)`), tagged `data-now-playing` for auto-follow.
 * Words are indexed once and looked up by binary search per tick, so
 * playback costs O(log n). Typing only shifts the indexed positions; a full
 * re-index (walk + sort) happens on `REINDEX_META` transactions.
 */
export const NowPlaying = Extension.create({
  name: 'nowPlaying',
  addProseMirrorPlugins() {
    const byTime = (doc: PMNode) => wordRanges(doc).sort((a, b) => a.start - b.start)
    return [
      new Plugin({
        key: nowPlayingKey,
        state: {
          init: (_, state) => ({ byTime: byTime(state.doc), time: -1 }),
          apply(tr, value, _old, state) {
            const time = tr.getMeta(nowPlayingKey) as number | undefined
            let index = value.byTime
            if (tr.getMeta(REINDEX_META)) index = byTime(state.doc)
            else if (tr.docChanged) index = mapRanges(value.byTime, tr)
            return { byTime: index, time: time ?? value.time }
          },
        },
        props: {
          decorations(state: EditorState) {
            const value = nowPlayingKey.getState(state)
            if (!value || value.time < 0) return null
            const { byTime: index, time } = value
            let lo = 0
            let hi = index.length - 1
            let found = -1
            while (lo <= hi) {
              const mid = (lo + hi) >> 1
              if (index[mid].start <= time) {
                found = mid
                lo = mid + 1
              } else hi = mid - 1
            }
            const hit = found >= 0 ? index[found] : null
            if (!hit || time > hit.end) return null
            return DecorationSet.create(state.doc, [
              Decoration.inline(hit.from, hit.to, {
                class: 'rounded bg-info-subtle',
                'data-now-playing': '',
              }),
            ])
          },
        },
      }),
    ]
  },
})

export interface CommentRange {
  id: string
  startTokenId: string
  endTokenId: string
  resolved: boolean
}

export interface OverlayState {
  comments: CommentRange[]
  activeCommentId: string | null
  searchQuery: string
  currentMatch: number
}

export const overlaysKey = new PluginKey<{
  overlay: OverlayState
  set: DecorationSet
  matches: WordRange[]
}>('transcriptOverlays')

/** Words whose text contains the (case-insensitive) query. */
export function searchMatches(words: WordRange[], doc: PMNode, query: string): WordRange[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  return words.filter((w) => doc.textBetween(w.from, w.to).toLowerCase().includes(q))
}

function buildOverlays(doc: PMNode, overlay: OverlayState) {
  const words = wordRanges(doc)
  const byId = new Map(words.map((w) => [w.id, w]))
  const decorations: Decoration[] = []
  for (const comment of overlay.comments) {
    const start = byId.get(comment.startTokenId)
    const end = byId.get(comment.endTokenId)
    if (!start || !end || end.to <= start.from) continue
    const active = comment.id === overlay.activeCommentId
    decorations.push(
      Decoration.inline(start.from, end.to, {
        class: `underline decoration-2 underline-offset-2 ${
          comment.resolved ? 'decoration-success' : 'decoration-warning'
        }${active ? ' bg-warning-subtle' : ''}`,
        'data-comment-id': comment.id,
      }),
    )
  }
  const matches = searchMatches(words, doc, overlay.searchQuery)
  matches.forEach((m, i) => {
    decorations.push(
      Decoration.inline(m.from, m.to, {
        class: i === overlay.currentMatch ? 'rounded bg-warning' : 'rounded bg-warning-subtle',
        ...(i === overlay.currentMatch ? { 'data-current-match': '' } : {}),
      }),
    )
  })
  return { set: DecorationSet.create(doc, decorations), matches }
}

/**
 * Comment underlines (warning = open, success = resolved; the hovered or
 * selected comment also gets a background) and find-in-transcript matches.
 * Pushed in via `setMeta(overlaysKey, overlay)`. Rebuilt on new overlay
 * data or `REINDEX_META`; typing only maps the existing decorations.
 */
export const Overlays = Extension.create({
  name: 'transcriptOverlays',
  addProseMirrorPlugins() {
    const empty: OverlayState = {
      comments: [],
      activeCommentId: null,
      searchQuery: '',
      currentMatch: 0,
    }
    return [
      new Plugin({
        key: overlaysKey,
        state: {
          init: (_, state) => ({ overlay: empty, ...buildOverlays(state.doc, empty) }),
          apply(tr, value, _old, state) {
            const overlay = tr.getMeta(overlaysKey) as OverlayState | undefined
            if (overlay || tr.getMeta(REINDEX_META)) {
              const next = overlay ?? value.overlay
              return { overlay: next, ...buildOverlays(state.doc, next) }
            }
            if (!tr.docChanged) return value
            return {
              overlay: value.overlay,
              set: value.set.map(tr.mapping, tr.doc),
              matches: mapRanges(value.matches, tr),
            }
          },
        },
        props: {
          decorations: (state) => overlaysKey.getState(state)?.set ?? null,
        },
      }),
    ]
  },
})

/** Visual chunking: break at a sentence end once a chunk has run this long… */
const TARGET_SECONDS = 30
/** …or regardless, once it has run this long (unpunctuated ASR output). */
const MAX_SECONDS = 45

function endsSentence(text: string): boolean {
  return /[.!?]$/.test(text.trim())
}

export const chunkTimecodesKey = new PluginKey<DecorationSet>('chunkTimecodes')

function buildChunkTimecodes(doc: PMNode): DecorationSet {
  const widgets: Decoration[] = []
  const words = wordRanges(doc)
  let w = 0
  doc.forEach((node, offset) => {
    const end = offset + node.nodeSize
    let chunkStart: number | null = null
    let previousText = ''
    for (; w < words.length && words[w].to <= end; w++) {
      const word = words[w]
      const first = chunkStart === null
      const elapsed = first ? 0 : word.start - (chunkStart as number)
      if (
        first ||
        (elapsed >= TARGET_SECONDS && endsSentence(previousText)) ||
        elapsed >= MAX_SECONDS
      ) {
        chunkStart = word.start
        const time = formatTime(word.start)
        widgets.push(
          Decoration.widget(
            word.from,
            () => {
              const el = document.createElement('span')
              el.contentEditable = 'false'
              el.className = `block font-mono text-small text-text-muted select-none mb-0.5${
                first ? '' : ' pt-3'
              }`
              el.textContent = time
              return el
            },
            { side: -1, key: `chunk-${time}-${first}`, ignoreSelection: true },
          ),
        )
      }
      previousText = doc.textBetween(word.from, word.to)
    }
  })
  return DecorationSet.create(doc, widgets)
}

/**
 * Display-only paragraph rhythm, matching the read-only viewer: a timecode at
 * each paragraph's start, and inside long paragraphs a visual break plus
 * timecode at a sentence end after ~30s (forced at ~45s). Nothing here is
 * stored or editable. Rebuilt on `REINDEX_META`, shifted while typing.
 */
export const ChunkTimecodes = Extension.create({
  name: 'chunkTimecodes',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: chunkTimecodesKey,
        state: {
          init: (_, state) => buildChunkTimecodes(state.doc),
          apply: (tr, value, _old, state) => {
            if (tr.getMeta(REINDEX_META)) return buildChunkTimecodes(state.doc)
            return tr.docChanged ? value.map(tr.mapping, tr.doc) : value
          },
        },
        props: { decorations: (state) => chunkTimecodesKey.getState(state) ?? null },
      }),
    ]
  },
})

export const highlightsKey = new PluginKey<DecorationSet>('highlights')

/** One inline decoration per run of consecutive highlighted words in a
 * paragraph, so the spaces between them are highlighted too. */
function buildHighlights(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = []
  let run: { from: number; to: number; paragraph: number } | null = null
  const close = () => {
    if (run) {
      decorations.push(
        Decoration.inline(run.from, run.to, {
          class: 'bg-highlight-subtle',
          'data-highlight': '',
        }),
      )
    }
    run = null
  }
  for (const word of wordRanges(doc)) {
    const mark = doc.nodeAt(word.from)?.marks.find((m) => m.type.name === 'token')
    if (!mark?.attrs.highlighted) {
      close()
      continue
    }
    const paragraph = doc.resolve(word.from).index(0)
    if (run && run.paragraph === paragraph) run.to = word.to
    else {
      close()
      run = { from: word.from, to: word.to, paragraph }
    }
  }
  close()
  return DecorationSet.create(doc, decorations)
}

/** Draws the user's highlights (the token mark's `highlighted` flag).
 * Rebuilt on `REINDEX_META`, which every highlight change, save and
 * structural edit carries; shifted while typing. */
export const Highlights = Extension.create({
  name: 'highlights',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: highlightsKey,
        state: {
          init: (_, state) => buildHighlights(state.doc),
          apply: (tr, value, _old, state) => {
            if (tr.getMeta(REINDEX_META)) return buildHighlights(state.doc)
            return tr.docChanged ? value.map(tr.mapping, tr.doc) : value
          },
        },
        props: { decorations: (state) => highlightsKey.getState(state) ?? null },
      }),
    ]
  },
})

export interface SpeakerOption {
  id: string
  label: string
}

export interface SpeakerLabelsState {
  names: Map<string, string>
  options: SpeakerOption[]
  editable: boolean
  /** Called with the offset of the paragraph whose label changed. */
  onChange: (paragraphOffset: number, speakerId: string | null) => void
}

export const speakerLabelsKey = new PluginKey<SpeakerLabelsState>('speakerLabels')

const UNKNOWN = '__unknown__'

/** A non-editable speaker label above each paragraph that changes speaker —
 * a picker when editable, reassigning that whole speaker block. Pushed in via
 * `setMeta(speakerLabelsKey, state)`. */
export const SpeakerLabels = Extension.create({
  name: 'speakerLabels',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: speakerLabelsKey,
        state: {
          init: (): SpeakerLabelsState => ({
            names: new Map(),
            options: [],
            editable: false,
            onChange: () => {},
          }),
          apply: (tr, value) =>
            (tr.getMeta(speakerLabelsKey) as SpeakerLabelsState | undefined) ?? value,
        },
        props: {
          decorations(state) {
            const labels = speakerLabelsKey.getState(state)
            if (!labels) return null
            const widgets: Decoration[] = []
            let previous: string | null | undefined
            state.doc.forEach((node, offset) => {
              const speakerId = node.attrs.speakerId as string | null
              if (speakerId !== previous) {
                const label = speakerId
                  ? (labels.names.get(speakerId) ?? 'Speaker')
                  : 'Unknown speaker'
                widgets.push(
                  Decoration.widget(
                    offset,
                    () => {
                      const el = document.createElement('div')
                      el.className =
                        'pt-2 pb-1 text-small font-semibold text-text-muted select-none'
                      el.contentEditable = 'false'
                      if (!labels.editable) {
                        el.textContent = label
                        return el
                      }
                      const select = document.createElement('select')
                      select.setAttribute('aria-label', 'Speaker')
                      select.className =
                        'cursor-pointer rounded bg-transparent font-semibold text-text-muted hover:text-text'
                      for (const option of [
                        { id: UNKNOWN, label: 'Unknown speaker' },
                        ...labels.options,
                      ]) {
                        const o = document.createElement('option')
                        o.value = option.id
                        o.textContent = option.label
                        select.appendChild(o)
                      }
                      select.value = speakerId ?? UNKNOWN
                      select.addEventListener('change', () =>
                        labels.onChange(offset, select.value === UNKNOWN ? null : select.value),
                      )
                      el.appendChild(select)
                      return el
                    },
                    {
                      side: -1,
                      key: `speaker-${offset}-${speakerId}-${label}-${labels.editable}-${labels.options.length}`,
                      ignoreSelection: true,
                      stopEvent: () => true,
                    },
                  ),
                )
              }
              previous = speakerId
            })
            return DecorationSet.create(state.doc, widgets)
          },
        },
      }),
    ]
  },
})

export interface StructureHandlers {
  onEnter: () => void
  onJoin: (direction: 'backward' | 'forward') => void
  onSave: () => void
}

/** Lets a transaction add or remove paragraphs (structural ops only). */
export const STRUCTURE_META = 'transcriptStructure'

/**
 * Paragraph structure goes through the server, never through plain editing:
 * Enter and joining paragraphs (Backspace at a paragraph's start, Delete at
 * its end) are routed to `handlers`, and any other transaction that would add
 * or remove paragraphs (deleting a selection across paragraphs, pasting
 * multiple lines) is rejected. Pasted line breaks become spaces.
 */
export const ParagraphStructure = Extension.create<{ handlers: { current: StructureHandlers } }>({
  name: 'paragraphStructure',
  addOptions() {
    return { handlers: { current: { onEnter: () => {}, onJoin: () => {}, onSave: () => {} } } }
  },
  addKeyboardShortcuts() {
    const handlers = this.options.handlers
    const caret = () => {
      const { $from, empty } = this.editor.state.selection
      return { empty, $from }
    }
    return {
      Enter: () => {
        if (this.editor.isEditable) handlers.current.onEnter()
        return true
      },
      'Shift-Enter': () => true,
      'Mod-s': () => {
        handlers.current.onSave()
        return true
      },
      Backspace: () => {
        const { empty, $from } = caret()
        if (!empty || $from.parentOffset !== 0) return false
        if (this.editor.isEditable) handlers.current.onJoin('backward')
        return true
      },
      Delete: () => {
        const { empty, $from } = caret()
        if (!empty || $from.parentOffset !== $from.parent.content.size) return false
        if (this.editor.isEditable) handlers.current.onJoin('forward')
        return true
      },
    }
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (tr, state) =>
          !tr.docChanged ||
          Boolean(tr.getMeta(STRUCTURE_META)) ||
          tr.doc.childCount === state.doc.childCount,
        props: {
          transformPastedText: (text) => text.replace(/\s*\n\s*/g, ' '),
        },
      }),
    ]
  },
})

export function transcriptExtensions(handlers: { current: StructureHandlers }) {
  return [
    StarterKit.configure({
      paragraph: false,
      heading: false,
      blockquote: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      listKeymap: false,
      codeBlock: false,
      code: false,
      bold: false,
      italic: false,
      strike: false,
      underline: false,
      link: false,
      horizontalRule: false,
      hardBreak: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
    }),
    TranscriptParagraph,
    TokenMark,
    Highlights,
    NowPlaying,
    Overlays,
    ChunkTimecodes,
    SpeakerLabels,
    ParagraphStructure.configure({ handlers }),
  ]
}
