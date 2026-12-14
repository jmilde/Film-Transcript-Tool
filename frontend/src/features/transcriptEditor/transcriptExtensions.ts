import { Extension, Mark, Node, mergeAttributes } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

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

/** A word's link to its server token: id plus timing. Inclusive, so typing
 * inside or at the end of a word stays under its mark — the server re-diffs
 * the paragraph on save anyway, so the mark only needs to be close enough for
 * playback highlighting and double-click-to-play. */
export const TokenMark = Mark.create({
  name: 'token',
  inclusive: true,
  addAttributes() {
    return {
      id: { default: null, renderHTML: (a) => ({ 'data-token-id': a.id as string }) },
      start: { default: 0, renderHTML: () => ({}) },
      end: { default: 0, renderHTML: () => ({}) },
    }
  },
  parseHTML: () => [{ tag: 'span[data-token-id]' }],
  renderHTML: ({ HTMLAttributes }) => ['span', HTMLAttributes, 0],
})

interface TimedRange {
  start: number
  end: number
  from: number
  to: number
}

function indexTokens(doc: PMNode): TimedRange[] {
  const ranges: TimedRange[] = []
  doc.descendants((node, pos) => {
    if (!node.isText) return
    const mark = node.marks.find((m) => m.type.name === 'token')
    if (!mark) return
    ranges.push({
      start: mark.attrs.start as number,
      end: mark.attrs.end as number,
      from: pos,
      to: pos + node.nodeSize,
    })
  })
  return ranges.sort((a, b) => a.start - b.start)
}

export const nowPlayingKey = new PluginKey<{ index: TimedRange[]; time: number }>('nowPlaying')

/**
 * Highlights the word being spoken at the player's current time (pushed in via
 * `setMeta(nowPlayingKey, time)`). The doc's words are indexed once per doc
 * change and looked up by binary search per tick, so playback costs O(log n)
 * rather than a full-document walk four times a second.
 */
export const NowPlaying = Extension.create({
  name: 'nowPlaying',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: nowPlayingKey,
        state: {
          init: (_, state) => ({ index: indexTokens(state.doc), time: -1 }),
          apply(tr, value, _old, state) {
            const time = tr.getMeta(nowPlayingKey) as number | undefined
            return {
              index: tr.docChanged ? indexTokens(state.doc) : value.index,
              time: time ?? value.time,
            }
          },
        },
        props: {
          decorations(state: EditorState) {
            const value = nowPlayingKey.getState(state)
            if (!value || value.time < 0) return null
            const { index, time } = value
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
              Decoration.inline(hit.from, hit.to, { class: 'rounded bg-info-subtle' }),
            ])
          },
        },
      }),
    ]
  },
})

export const speakerLabelsKey = new PluginKey<Map<string, string>>('speakerLabels')

/** A non-editable speaker label above each paragraph that changes speaker;
 * names are pushed in via `setMeta(speakerLabelsKey, map)`. */
export const SpeakerLabels = Extension.create({
  name: 'speakerLabels',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: speakerLabelsKey,
        state: {
          init: () => new Map<string, string>(),
          apply: (tr, value) =>
            (tr.getMeta(speakerLabelsKey) as Map<string, string> | undefined) ?? value,
        },
        props: {
          decorations(state) {
            const names = speakerLabelsKey.getState(state) ?? new Map<string, string>()
            const widgets: Decoration[] = []
            let previous: string | null | undefined
            state.doc.forEach((node, offset) => {
              const speakerId = node.attrs.speakerId as string | null
              if (speakerId !== previous) {
                const label = speakerId ? (names.get(speakerId) ?? 'Speaker') : 'Unknown speaker'
                widgets.push(
                  Decoration.widget(
                    offset,
                    () => {
                      const el = document.createElement('div')
                      el.className =
                        'pt-2 pb-1 text-small font-semibold text-text-muted select-none'
                      el.contentEditable = 'false'
                      el.textContent = label
                      return el
                    },
                    { side: -1, key: `speaker-${offset}-${label}` },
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

/**
 * Phase-1 guard: paragraph structure isn't saved yet, so Enter and joining
 * paragraphs (Backspace at a paragraph's start, Delete at its end) are
 * blocked rather than producing a doc the save loop can't express.
 */
export const LockParagraphs = Extension.create({
  name: 'lockParagraphs',
  addKeyboardShortcuts() {
    const atStart = () => {
      const { $from, empty } = this.editor.state.selection
      return empty && $from.parentOffset === 0
    }
    const atEnd = () => {
      const { $from, empty } = this.editor.state.selection
      return empty && $from.parentOffset === $from.parent.content.size
    }
    return {
      Enter: () => true,
      'Shift-Enter': () => true,
      Backspace: () => atStart(),
      Delete: () => atEnd(),
    }
  },
})

export const transcriptExtensions = [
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
  NowPlaying,
  SpeakerLabels,
  LockParagraphs,
]
