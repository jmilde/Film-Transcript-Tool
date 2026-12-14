import { useEffect, useRef, useState } from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import type { Editor } from '@tiptap/core'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'
import { normalizeText, transcriptToDoc } from './transcriptDoc'
import { nowPlayingKey, speakerLabelsKey, transcriptExtensions } from './transcriptExtensions'

const SAVE_DEBOUNCE_MS = 1000
const FROM_SERVER = 'transcriptEditorFromServer'

export interface ReplaceRangeInput {
  startTokenId: string
  endTokenId: string
  text: string
}

interface TranscriptEditorProps {
  transcript: Transcript
  speakerNames: Map<string, string>
  canEdit: boolean
  currentTime: number
  onPlayFrom: (seconds: number) => void
  /** Persists one paragraph's text (`POST /tokens/replace`); returns the
   * paragraph's tokens afterwards. Injected so the dev spike page can run
   * without a backend. */
  replaceRange: (input: ReplaceRangeInput) => Promise<Token[]>
  onSaved?: () => void
}

type SaveStatus = 'saved' | 'saving' | 'error'

/**
 * SPIKE — a free-typing transcript editor (TipTap) over the structured model.
 *
 * The user types freely; every ~1s of idle, each paragraph whose text differs
 * from what the server last confirmed is sent as one range-replace, bounded by
 * the paragraph's first/last token ids. The server diffs old vs new words, so
 * edits, splits, merges, inserts and deletes inside a paragraph all go through
 * that one call and unchanged words keep their tokens and timing. The editor
 * itself is the optimistic state; responses only refresh token marks and the
 * paragraph's bounding ids, without touching the text or the selection.
 * Paragraph structure (Enter / joining paragraphs) is locked in this phase.
 */
export function TranscriptEditor({
  transcript,
  speakerNames,
  canEdit,
  currentTime,
  onPlayFrom,
  replaceRange,
  onSaved,
}: TranscriptEditorProps) {
  const [status, setStatus] = useState<SaveStatus>('saved')
  const inFlight = useRef(new Set<string>())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const callbacks = useRef({ replaceRange, onSaved, onPlayFrom })
  callbacks.current = { replaceRange, onSaved, onPlayFrom }

  function schedule() {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS)
  }

  function flush() {
    const editor = editorRef.current
    if (!editor) return
    editor.state.doc.forEach((node) => {
      const { key, firstTokenId, lastTokenId, savedText } = node.attrs as Record<string, string>
      const text = normalizeText(node.textContent)
      if (text === savedText || inFlight.current.has(key) || !firstTokenId || !lastTokenId) return
      inFlight.current.add(key)
      setStatus('saving')
      callbacks.current
        .replaceRange({ startTokenId: firstTokenId, endTokenId: lastTokenId, text })
        .then((tokens) => reconcile(key, text, tokens))
        .catch(() => setStatus('error'))
        .finally(() => {
          inFlight.current.delete(key)
          if (inFlight.current.size === 0) setStatus((s) => (s === 'error' ? s : 'saved'))
        })
    })
  }

  /** Folds a save response back in without touching text or selection: re-marks
   * each word with its (possibly new) token, and refreshes the paragraph's
   * bounding ids. If the user kept typing meanwhile, only the ids are updated
   * and another save is scheduled. */
  function reconcile(key: string, sent: string, tokens: Token[]) {
    const editor = editorRef.current
    if (!editor) return
    const { state } = editor
    let target: { pos: number; node: typeof state.doc } | null = null
    state.doc.forEach((node, offset) => {
      if (node.attrs.key === key) target = { pos: offset, node }
    })
    if (!target) return
    const { pos, node } = target as { pos: number; node: typeof state.doc }
    const tokenType = state.schema.marks.token
    const tr = state.tr
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      firstTokenId: tokens[0]?.id ?? null,
      lastTokenId: tokens[tokens.length - 1]?.id ?? null,
      savedText: sent,
    })
    const current = normalizeText(node.textContent)
    if (current === sent && tokens.length > 0) {
      const start = pos + 1
      tr.removeMark(start, start + node.content.size, tokenType)
      // Word ranges in the paragraph's actual text (which may hold extra spaces).
      let i = 0
      for (const match of node.textContent.matchAll(/\S+/g)) {
        const token = tokens[i++]
        if (!token) break
        const from = start + (match.index ?? 0)
        tr.addMark(
          from,
          from + match[0].length,
          tokenType.create({ id: token.id, start: token.start_time, end: token.end_time }),
        )
      }
    } else if (current !== sent) {
      schedule()
    }
    tr.setMeta('addToHistory', false).setMeta(FROM_SERVER, true)
    editor.view.dispatch(tr)
    callbacks.current.onSaved?.()
  }

  const editor = useEditor(
    {
      extensions: transcriptExtensions,
      content: transcriptToDoc(transcript),
      editable: canEdit,
      editorProps: {
        attributes: { class: 'outline-none px-4 py-2', spellcheck: 'false' },
        handleDoubleClick(view, pos) {
          const marks = view.state.doc.resolve(pos).marks()
          const token = marks.find((m) => m.type.name === 'token')
          if (token) callbacks.current.onPlayFrom(token.attrs.start as number)
          return false
        },
      },
      onCreate: () => performance.mark('transcript-editor:ready'),
      onUpdate: ({ transaction }) => {
        if (transaction.getMeta(FROM_SERVER)) return
        schedule()
      },
      onDestroy: () => {
        if (timer.current) clearTimeout(timer.current)
      },
    },
    [transcript.id],
  )

  // Tracks the live instance (not set from `onCreate`/`onDestroy`: React's dev
  // double-mount destroys the first instance after the second is created,
  // which left the save loop pointing at nothing).
  useEffect(() => {
    editorRef.current = editor
  }, [editor])

  // The project role (and so `canEdit`) loads after the editor is created.
  useEffect(() => {
    if (editor && editor.isEditable !== canEdit) editor.setEditable(canEdit)
  }, [editor, canEdit])

  useEffect(() => {
    if (!editor) return
    editor.view.dispatch(editor.state.tr.setMeta(nowPlayingKey, currentTime))
  }, [editor, currentTime])

  useEffect(() => {
    if (!editor) return
    editor.view.dispatch(editor.state.tr.setMeta(speakerLabelsKey, speakerNames))
  }, [editor, speakerNames])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-glass-line px-4 py-1.5 text-small text-text-muted">
        <span className="font-semibold">Editor (spike)</span>
        <span data-testid="save-status" className="ml-auto">
          {status === 'saving' ? 'Saving…' : status === 'error' ? 'Save failed' : 'Saved'}
        </span>
      </div>
      <div className="flex-1 overflow-y-auto">
        <EditorContent editor={editor} />
      </div>
    </div>
  )
}
