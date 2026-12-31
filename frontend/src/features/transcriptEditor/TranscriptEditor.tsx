import { useEffect, useMemo, useRef, useState } from 'react'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import type { Editor } from '@tiptap/core'
import { Node as PMNode } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import type { Transaction } from '@tiptap/pm/state'
import {
  ArrowLeftToLine as SetStartIcon,
  ArrowRightToLine as SetEndIcon,
  ChevronDown as ChevronDownIcon,
  ChevronUp as ChevronUpIcon,
  X as CloseIcon,
  MessageSquare as CommentIcon,
  Copy as CopyIcon,
  FileText as DocumentIcon,
  Highlighter as HighlighterIcon,
  Play as PlayIcon,
  Search as SearchIcon,
  UserRound as SpeakerIcon,
} from 'lucide-react'
import { setRangeHighlight, setTokenTiming } from '../../api/hooks/useTokens'
import { ApiError } from '../../api/client'
import { Button } from '../../components/ui/Button'
import type { Speaker } from '../../api/hooks/useSpeakers'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'
import {
  reassignRangeSpeaker,
  setParagraphBreak,
  splitSegment,
  updateSegment,
} from '../../api/hooks/useTranscripts'
import { transcriptAnchor, useCreateComment } from '../../api/hooks/useComments'
import type { Comment } from '../../api/hooks/useComments'
import { useCommentsStore } from '../../store/comments'
import { useSelectionStore } from '../../store/selection'
import { useDocumentPanelStore } from '../../store/documentPanel'
import { usePlaybackStore } from '../../store/playback'
import { SelectionToolbar } from '../toolbar/SelectionToolbar'
import type { ToolbarAction } from '../toolbar/SelectionToolbar'
import { formatTime } from '../player/format'
import { speakerLabel } from '../transcript/speakerLabel'
import { SpeakerBar } from '../transcript/SpeakerBar'
import { normalizeText, transcriptToDoc } from './transcriptDoc'
import { fullRange, locateStretch, narrowRange, paragraphWords } from './narrowSave'
import type { SaveRange } from './narrowSave'
import {
  joinParagraphs,
  setBlockSpeaker,
  setRangeSpeaker,
  splitParagraphAt,
} from './structureEdits'
import {
  REINDEX_META,
  nowPlayingKey,
  overlaysKey,
  speakerLabelsKey,
  transcriptExtensions,
  wordRanges,
} from './transcriptExtensions'
import type { StructureHandlers, WordRange } from './transcriptExtensions'
import type { SegmentLayout } from '../../api/hooks/useTranscripts'

const SAVE_DEBOUNCE_MS = 1000
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 30_000
/** Automatic retries of a save the server keeps failing (5xx) before the
 * editor stops and asks: about a minute at the backoff above. Network
 * failures (offline, a dropped connection) keep retrying, since they pass. */
const MAX_SERVER_RETRIES = 6
const FROM_SERVER = 'transcriptEditorFromServer'

/** The segment endpoints the editor's structural edits use; injectable so the
 * dev spike page can run them without a backend. */
export interface SegmentApi {
  split: typeof splitSegment
  setParagraphBreak: typeof setParagraphBreak
  update: typeof updateSegment
}

const REAL_SEGMENT_API: SegmentApi = {
  split: splitSegment,
  setParagraphBreak,
  update: updateSegment,
}

/** A structural change's local follow-up: transform the doc in place, or
 * rebuild it from the server (focusing a token). */
type StructuralResult =
  | { kind: 'local'; apply: (state: EditorState) => Transaction | null }
  | { kind: 'reload'; focusTokenId?: string }
  | undefined

let localKey = 0

export interface ReplaceRangeInput {
  startTokenId: string
  endTokenId: string
  text: string
}

interface TranscriptEditorProps {
  transcript: Transcript
  speakers: Speaker[] | undefined
  comments?: Comment[] | undefined
  canEdit: boolean
  currentTime: number
  videoId: string
  /** Seek without playing — a viewer's plain click on a word. */
  onSeekToken: (seconds: number) => void
  onPlayFrom: (seconds: number) => void
  onPlaySelection: (start: number, end: number) => void
  /** Persists one paragraph's text (`POST /tokens/replace`); returns the
   * paragraph's tokens afterwards. Injected so the dev spike page can run
   * without a backend. */
  replaceRange: (input: ReplaceRangeInput) => Promise<Token[]>
  /** Fetches the current transcript, rejecting if it can't — used to rebuild
   * the document from the server (a fallback after structural changes, and
   * to recover after a failed write). */
  reloadTranscript: () => Promise<Transcript | undefined>
  /** Runs after each text save the server confirms. */
  onSaved?: () => void
  segmentApi?: SegmentApi
  /** `POST /tokens/highlight`; injectable like `replaceRange`. */
  setHighlight?: (input: {
    startTokenId: string
    endTokenId: string
    isHighlighted: boolean
  }) => Promise<unknown>
  /** `PATCH /tokens/{id}/timing`; injectable like `replaceRange`. */
  setTiming?: typeof setTokenTiming
  /** The exact playhead, read when a word's timing is set from it. Defaults
   * to `currentTime`, which only updates a few times a second. */
  getPlayhead?: () => number
  /** Adds a speaker by hand (`POST /videos/{id}/speakers`) and resolves to
   * it once `speakers` will include it. Without it, the speaker picker
   * offers only the existing speakers. */
  createSpeaker?: (name: string) => Promise<Speaker>
}

type Status = 'saved' | 'saving' | 'working' | 'error'

/** A failed write the user has to know about, shown as a banner. Text saves
 * have their own state (`saveError`), since they clear themselves once the
 * paragraph saves. */
type Problem =
  /** A highlight didn't save; its words were reverted. */
  | { kind: 'highlight' }
  /** Setting a word's timing from the playhead didn't save. */
  | { kind: 'timing' }
  /** A speaker added from the picker couldn't be created. */
  | { kind: 'speaker' }
  /** A paragraph/speaker change failed part-way, so the document was rebuilt
   * from the server to match what was actually stored. */
  | { kind: 'reloaded' }
  /** A rebuild from the server failed too: editing is locked. */
  | { kind: 'offline' }

/** Why a save failed, which decides what retrying can do:
 * - `transient`: the network or the session (offline, a timeout, an expired
 *   token, rate limiting) — retried until it passes;
 * - `server`: the server failed (5xx) — retried a few times, then the
 *   editor stops and asks, since retrying the same request may never help;
 * - `rejected`: the server refused the request itself (validation, a
 *   missing token) — retrying can't help. */
type FailureKind = 'transient' | 'server' | 'rejected'

function failureKind(error: unknown): FailureKind {
  if (!(error instanceof ApiError)) return 'transient'
  if ([401, 408, 429].includes(error.status)) return 'transient'
  return error.status >= 500 ? 'server' : 'rejected'
}

/** The text-save banner's state: `retryable` unless the server rejected an
 * edit; `stalled` once automatic retries of a server failure have stopped. */
interface SaveError {
  retryable: boolean
  stalled: boolean
}

interface SelectionInfo {
  from: number
  to: number
  text: string
  words: WordRange[]
}

function wordsIn(editor: Editor, from: number, to: number): WordRange[] {
  return wordRanges(editor.state.doc).filter((w) => w.to > from && w.from < to)
}

/**
 * The free-typing transcript editor (TipTap) over the structured model —
 * see `docs/specs/2026-12-14-transcript-editor-design.md`.
 *
 * Text: the user types freely; ~1s after typing stops, each paragraph whose
 * text differs from what the server last confirmed is saved as one
 * range-replace over just its changed words, bounded by an unchanged word on
 * each side (see `narrowSave.ts`; the whole paragraph when no anchor can be
 * trusted). The server diffs old vs new words, so unchanged words keep their
 * tokens and timing. Responses only re-apply token marks, never text, so the
 * cursor doesn't move.
 *
 * Structure: Enter, joining paragraphs, and speaker changes first save any
 * pending text, then call the segment endpoints, then rebuild the document
 * from the server and put the cursor back by token id.
 */
export function TranscriptEditor({
  transcript,
  speakers,
  comments,
  canEdit,
  currentTime,
  videoId,
  onSeekToken,
  onPlayFrom,
  onPlaySelection,
  replaceRange,
  reloadTranscript,
  onSaved,
  segmentApi = REAL_SEGMENT_API,
  setHighlight = setRangeHighlight,
  setTiming = setTokenTiming,
  getPlayhead,
  createSpeaker,
}: TranscriptEditorProps) {
  const [status, setStatus] = useState<Status>('saved')
  const [problem, setProblem] = useState<Problem | null>(null)
  // Paragraph keys whose last save failed, and why.
  const failed = useRef(new Map<string, FailureKind>())
  const [saveError, setSaveError] = useState<SaveError | null>(null)
  function syncSaveError() {
    const failures = [...failed.current.values()]
    if (failures.length === 0) {
      cancelRetry(true)
      setSaveError(null)
      return
    }
    const retryable = !failures.includes('rejected')
    const stalled =
      retryable && failures.includes('server') && retryAttempt.current >= MAX_SERVER_RETRIES
    if (retryable && !stalled) scheduleRetry()
    setSaveError({ retryable, stalled })
  }

  // Automatic retries for saves that failed for a reason that can pass
  // (network, server, session): 1s, 2s, 4s… up to 30s between attempts, and
  // at once when the browser comes back online. The text stays in the
  // editor meanwhile; leaving the page with it unsaved asks first.
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retryAttempt = useRef(0)
  const unmounted = useRef(false)
  function scheduleRetry() {
    if (retryTimer.current || unmounted.current) return
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retryAttempt.current)
    retryAttempt.current += 1
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null
      flush()
    }, delay)
  }
  function cancelRetry(resetBackoff: boolean) {
    if (retryTimer.current) clearTimeout(retryTimer.current)
    retryTimer.current = null
    if (resetBackoff) retryAttempt.current = 0
  }
  function retryNow() {
    cancelRetry(true)
    void saveAll()
  }
  const pending = useRef(new Map<string, Promise<void>>())
  // Paragraph keys whose token marks may be stale (a save response arrived
  // after the words it covered were typed over), so their next save sends
  // the whole paragraph rather than trusting a mark as an anchor.
  const needsFullSave = useRef(new Set<string>())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const callbacks = useRef({
    replaceRange,
    onSaved,
    onPlayFrom,
    onSeekToken,
    reloadTranscript,
    segmentApi,
    setHighlight,
    setTiming,
    playhead: () => currentTime,
  })
  callbacks.current = {
    replaceRange,
    onSaved,
    onPlayFrom,
    onSeekToken,
    reloadTranscript,
    segmentApi,
    setHighlight,
    setTiming,
    playhead: getPlayhead ?? (() => currentTime),
  }
  // The last known document, so pending text can still be saved after the
  // editor is destroyed (navigating away within the debounce).
  const lastDoc = useRef<PMNode | null>(null)
  // The latest data pushed into the plugins, re-sent after a rebuild creates
  // a fresh editor state (whose plugins start out empty).
  const pluginMetas = useRef<{ time: number; speakers: unknown; overlays: unknown }>({
    time: -1,
    speakers: undefined,
    overlays: undefined,
  })

  function pushPluginMetas() {
    const editor = editorRef.current
    if (!editor) return
    const { time, speakers: speakerMeta, overlays } = pluginMetas.current
    const tr = editor.state.tr.setMeta(nowPlayingKey, time)
    if (speakerMeta) tr.setMeta(speakerLabelsKey, speakerMeta)
    if (overlays) tr.setMeta(overlaysKey, overlays)
    editor.view.dispatch(tr)
  }
  const handlers = useRef<StructureHandlers>({
    onEnter: () => {},
    onJoin: () => {},
    onSave: () => {},
  })

  // ----- text save loop ------------------------------------------------------

  function schedule() {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS)
  }

  function flush(doc: PMNode | null = editorRef.current?.state.doc ?? null) {
    if (!doc) return
    forgetSettledFailures(doc)
    doc.forEach((node) => {
      const { key, firstTokenId, lastTokenId, savedText } = node.attrs as Record<string, string>
      const text = normalizeText(node.textContent)
      if (!needsSave(node) || pending.current.has(key) || !firstTokenId || !lastTokenId) return
      setStatus('saving')
      // Only the changed stretch, unless this paragraph's marks can't be
      // trusted to name the right anchor tokens (see `reconcile`).
      const words = paragraphWords(node)
      const bounds = { firstTokenId, lastTokenId }
      const range = needsFullSave.current.has(key)
        ? fullRange(words, bounds)
        : narrowRange(words, savedText ? savedText.split(' ') : [], bounds)
      const request = callbacks.current
        .replaceRange({
          startTokenId: range.startTokenId,
          endTokenId: range.endTokenId,
          text: range.text,
        })
        .then((tokens) => {
          failed.current.delete(key)
          reconcile(key, text, range, tokens)
        })
        .catch((error: unknown) => {
          failed.current.set(key, failureKind(error))
        })
        .finally(() => {
          pending.current.delete(key)
          syncSaveError()
          if (pending.current.size === 0) {
            const next = failed.current.size ? 'error' : 'saved'
            setStatus((s) => (s === 'saving' || s === 'error' ? next : s))
          }
        })
      pending.current.set(key, request)
    })
  }

  /** Whether a paragraph has something to save: text the server hasn't
   * confirmed, or marks that may be stale (a whole-paragraph save is due,
   * even if the text went back to what the server has). */
  function needsSave(node: PMNode) {
    return (
      normalizeText(node.textContent) !== node.attrs.savedText ||
      needsFullSave.current.has(node.attrs.key as string)
    )
  }

  /** A failed paragraph that is no longer dirty (undone back to the saved
   * text) or no longer exists has nothing left to save: drop its failure so
   * it doesn't block everything that saves first. */
  function forgetSettledFailures(doc: PMNode) {
    if (failed.current.size === 0) return
    const dirty = new Set<string>()
    doc.forEach((node) => {
      if (needsSave(node)) dirty.add(node.attrs.key)
    })
    let changed = false
    for (const key of [...failed.current.keys()]) {
      if (dirty.has(key)) continue
      failed.current.delete(key)
      changed = true
    }
    if (!changed) return
    syncSaveError()
    if (failed.current.size === 0 && pending.current.size === 0) {
      setStatus((s) => (s === 'error' ? 'saved' : s))
    }
  }

  /** Whether any paragraph has text the server hasn't confirmed (and could
   * be sent: it has token bounds). */
  function isDirty() {
    const editor = editorRef.current
    if (!editor) return false
    let dirty = false
    editor.state.doc.forEach((node) => {
      const { firstTokenId, lastTokenId } = node.attrs
      if (firstTokenId && lastTokenId && needsSave(node)) dirty = true
    })
    return dirty
  }

  /** Saves every pending paragraph now and waits until all are confirmed.
   * Resolves false if any save failed (or text is still unsaved), so callers
   * that need saved token ids stop instead of working on unsaved text. */
  async function saveAll(): Promise<boolean> {
    if (timer.current) clearTimeout(timer.current)
    for (let i = 0; i < 5; i++) {
      flush()
      const inFlight = [...pending.current.values()]
      if (inFlight.length === 0 && !isDirty()) return failed.current.size === 0
      await Promise.allSettled(inFlight)
      if (failed.current.size > 0) return false
    }
    return false
  }

  /** Folds a save response back in without touching text or selection:
   * the sent stretch's words get the response's token marks, wherever that
   * stretch is now. If typing meanwhile changed the stretch itself, its marks
   * can't be matched up, so the paragraph's next save is a whole-paragraph
   * one (which needs no anchors) — every saved word must end up marked. */
  function reconcile(key: string, sent: string, range: SaveRange, tokens: Token[]) {
    const editor = editorRef.current
    if (!editor || editor.isDestroyed) return
    const { state } = editor
    let pos = -1
    state.doc.forEach((node, offset) => {
      if (node.attrs.key === key) pos = offset
    })
    if (pos < 0) return
    const node = state.doc.child(state.doc.resolve(pos).index())
    const tokenType = state.schema.marks.token
    const tr = state.tr
    // The paragraph's bounding tokens change only if the range reached its
    // edge. An emptied paragraph has no visible tokens left; keep its old
    // bounds, which the server accepts for typing words back into it.
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      firstTokenId: (range.touchesStart && tokens[0]?.id) || node.attrs.firstTokenId,
      lastTokenId: (range.touchesEnd && tokens[tokens.length - 1]?.id) || node.attrs.lastTokenId,
      savedText: sent,
    })
    const words = paragraphWords(node)
    const at = locateStretch(
      sent ? sent.split(' ') : [],
      words.map((w) => w.text),
      range.first,
      range.last,
    )
    const count = range.last - range.first + 1
    if (at === null || tokens.length !== count) {
      if (tokens.length > 0) needsFullSave.current.add(key)
    } else {
      needsFullSave.current.delete(key)
      if (count > 0) {
        const start = pos + 1
        tr.removeMark(start + words[at].from, start + words[at + count - 1].to, tokenType)
        tokens.forEach((token, i) => {
          const word = words[at + i]
          tr.addMark(
            start + word.from,
            start + word.to,
            tokenType.create({
              id: token.id,
              start: token.start_time,
              end: token.end_time,
              segmentId: token.segment_id,
              highlighted: token.is_highlighted,
              estimated: token.timing_source === 'estimated',
            }),
          )
        })
      }
    }
    if (normalizeText(node.textContent) !== sent) schedule()
    tr.setMeta('addToHistory', false).setMeta(FROM_SERVER, true).setMeta(REINDEX_META, true)
    editor.view.dispatch(tr)
    callbacks.current.onSaved?.()
  }

  // ----- structural changes ------------------------------------------------

  /** Rebuilds the doc from the server as a fresh editor state — which also
   * clears undo history, since steps recorded against the old document can't
   * be replayed safely — keeping scroll and putting the cursor at the start
   * of `focusTokenId` (if given). */
  async function reloadDoc(focusTokenId?: string) {
    const editor = editorRef.current
    const fresh = await callbacks.current.reloadTranscript()
    if (!fresh) throw new Error('Could not reload the transcript')
    if (!editor) return
    const top = scrollRef.current?.scrollTop ?? 0
    const doc = PMNode.fromJSON(editor.schema, transcriptToDoc(fresh))
    const focus = focusTokenId ? wordRanges(doc).find((w) => w.id === focusTokenId) : null
    editor.view.updateState(
      EditorState.create({
        doc,
        plugins: editor.state.plugins,
        selection: focus ? TextSelection.create(doc, focus.from) : undefined,
      }),
    )
    pushPluginMetas()
    if (scrollRef.current) scrollRef.current.scrollTop = top
  }

  /** Runs a structural change: save text first, lock editing, call the
   * server, then apply the change locally or rebuild from the server. */
  async function structural(run: () => Promise<StructuralResult>) {
    const editor = editorRef.current
    if (!editor) return
    setStatus('working')
    editor.setEditable(false)
    try {
      // Unsaved text stays put: the save banner offers a retry.
      if (!(await saveAll())) {
        setStatus(failed.current.size ? 'error' : 'saved')
        return
      }
      const result = await run()
      if (result?.kind === 'local') {
        const tr = result.apply(editor.state)
        // A local mirror that can't apply (e.g. a word moved meanwhile)
        // falls back to rebuilding from the server.
        if (tr) editor.view.dispatch(tr.setMeta(FROM_SERVER, true))
        else await reloadDoc()
      } else if (result?.kind === 'reload') {
        await reloadDoc(result.focusTokenId)
      }
      setStatus('saved')
    } catch {
      // The change may have half-applied (several requests in a row), and
      // text was saved first — so show what the server actually has.
      await recoverFromServer('reloaded')
    } finally {
      // Locking editing blurs the editor; give focus back once it's editable
      // again so the next keystroke (e.g. Backspace to undo the split) lands.
      const editable = canEditRef.current && !offline.current
      editor.setEditable(editable)
      if (editable) editor.view.focus()
    }
  }

  /** Rebuilds the document from the server after a failed write, discarding
   * unsaved text; if even that fails, locks editing until a page reload. */
  async function recoverFromServer(reason: 'reloaded' | null) {
    try {
      await reloadDoc()
      failed.current.clear()
      syncSaveError()
      offline.current = false
      editorRef.current?.setEditable(canEditRef.current)
      setProblem(reason ? { kind: reason } : null)
      setStatus('saved')
    } catch {
      offline.current = true
      editorRef.current?.setEditable(false)
      setProblem({ kind: 'offline' })
      setStatus('error')
    }
  }
  const offline = useRef(false)
  const canEditRef = useRef(canEdit)
  canEditRef.current = canEdit

  function paragraphAt(pos: number) {
    const editor = editorRef.current!
    const $pos = editor.state.doc.resolve(pos)
    const index = $pos.index(0)
    return { index, node: editor.state.doc.child(index), start: $pos.start(1), end: $pos.end(1) }
  }

  function nextKey() {
    localKey += 1
    return `local-${localKey}`
  }

  /** Segments in document order with their words — the structure the range
   * speaker change needs, read from the editor instead of refetched. */
  function layoutOf(doc: PMNode): SegmentLayout {
    const segments: SegmentLayout['segments'] = []
    for (const word of wordRanges(doc)) {
      const last = segments[segments.length - 1]
      if (last && last.id === word.segmentId) last.tokens.push({ id: word.id })
      else if (word.segmentId) segments.push({ id: word.segmentId, tokens: [{ id: word.id }] })
    }
    return segments.length ? { segments } : { segments: [] }
  }

  handlers.current = {
    onSave: () => void saveAll(),
    onEnter: () =>
      void structural(async () => {
        const editor = editorRef.current!
        const pos = editor.state.selection.from
        const { start, end } = paragraphAt(pos)
        const words = wordRanges(editor.state.doc).filter((w) => w.from >= start && w.to <= end)
        // The word under or after the cursor starts the new paragraph.
        const index = words.findIndex((w) => pos < w.to)
        if (index <= 0) return
        const word = words[index]
        if (!word.segmentId) return
        const api = callbacks.current.segmentApi
        let segment: { from: string; to: string } | undefined
        if (words[index - 1].segmentId !== word.segmentId) {
          await api.setParagraphBreak(word.segmentId, true)
        } else {
          const [, tail] = await api.split(word.segmentId, word.id, true)
          segment = { from: word.segmentId, to: tail.id }
        }
        const key = nextKey()
        return { kind: 'local', apply: (state) => splitParagraphAt(state, word.id, key, segment) }
      }),
    onJoin: (direction) =>
      void structural(async () => {
        const editor = editorRef.current!
        const { index } = paragraphAt(editor.state.selection.from)
        const second = direction === 'backward' ? index : index + 1
        if (second <= 0 || second >= editor.state.doc.childCount) return
        const firstNode = editor.state.doc.child(second - 1)
        const secondNode = editor.state.doc.child(second)
        let offset = 0
        for (let i = 0; i < second; i++) offset += editor.state.doc.child(i).nodeSize
        const words = wordRanges(editor.state.doc).filter(
          (w) => w.from > offset && w.to < offset + secondNode.nodeSize,
        )
        const segmentIds = [...new Set(words.map((w) => w.segmentId).filter(Boolean))] as string[]
        if (segmentIds.length === 0) return
        const api = callbacks.current.segmentApi
        if (firstNode.attrs.speakerId === secondNode.attrs.speakerId) {
          await api.setParagraphBreak(segmentIds[0], false)
        } else {
          // Across speakers the joined words take the first speaker.
          for (const segmentId of segmentIds) {
            await api.update(segmentId, {
              speaker_id: firstNode.attrs.speakerId as string | null,
              starts_paragraph: false,
            })
          }
        }
        // Keyed by its first word, since joining can shift paragraph indices.
        const firstWord = words[0].id
        return {
          kind: 'local',
          apply: (state) => {
            const at = wordRanges(state.doc).find((w) => w.id === firstWord)
            return at ? joinParagraphs(state, state.doc.resolve(at.from).index(0)) : null
          },
        }
      }),
  }

  /** The speaker picker above a block reassigns every paragraph in it. */
  function changeBlockSpeaker(paragraphOffset: number, speakerId: string | null) {
    void structural(async () => {
      const editor = editorRef.current!
      const { doc } = editor.state
      const first = doc.resolve(paragraphOffset).index(0)
      const blockSpeaker = doc.child(first).attrs.speakerId as string | null
      let end = first
      while (end + 1 < doc.childCount && doc.child(end + 1).attrs.speakerId === blockSpeaker) end++
      let from = 0
      for (let i = 0; i < first; i++) from += doc.child(i).nodeSize
      let to = from
      for (let i = first; i <= end; i++) to += doc.child(i).nodeSize
      const words = wordRanges(doc).filter((w) => w.from >= from && w.to <= to)
      const segmentIds = [...new Set(words.map((w) => w.segmentId).filter(Boolean))] as string[]
      for (const segmentId of segmentIds) {
        await callbacks.current.segmentApi.update(segmentId, { speaker_id: speakerId })
      }
      return {
        kind: 'local',
        apply: (state) => setBlockSpeaker(state, first, end, speakerId),
      }
    })
  }

  // ----- editor --------------------------------------------------------------

  const editor = useEditor(
    {
      extensions: transcriptExtensions(handlers),
      // Re-render only via the `useEditorState` selectors below, not on every
      // keystroke/playback transaction.
      shouldRerenderOnTransaction: false,
      content: transcriptToDoc(transcript),
      editable: canEdit,
      editorProps: {
        attributes: { class: 'outline-none px-4 py-2', spellcheck: 'false' },
        handleDOMEvents: {
          // Hovering a commented range previews it in the comments panel.
          mouseover: (_view, event) => {
            const el = (event.target as HTMLElement | null)?.closest('[data-comment-id]')
            const id = el?.getAttribute('data-comment-id') ?? null
            if (useCommentsStore.getState().hoveredId !== id) useCommentsStore.getState().hover(id)
            return false
          },
          mouseleave: () => {
            useCommentsStore.getState().hover(null)
            return false
          },
        },
        handleKeyDown(view, event) {
          // Alt+I / Alt+O set the start / end of the selected (or cursor's)
          // word to the playhead — "mark in/out" as in editing software.
          // Matched on the physical key so it works on any keyboard layout.
          if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false
          const edge = event.code === 'KeyI' ? 'start' : event.code === 'KeyO' ? 'end' : null
          if (!edge || !view.editable) return false
          event.preventDefault()
          void timingRef.current(edge)
          return true
        },
        handleDoubleClick(view, pos) {
          const token = view.state.doc
            .resolve(pos)
            .marks()
            .find((m) => m.type.name === 'token')
          if (token) callbacks.current.onPlayFrom(token.attrs.start as number)
          return false
        },
        handleClick(view, pos) {
          // Read-only (viewer role): a plain click seeks to the word, as in
          // the read-only viewer; editors get a cursor instead.
          if (!view.editable) {
            const token = view.state.doc
              .resolve(pos)
              .marks()
              .find((m) => m.type.name === 'token')
            if (token) callbacks.current.onSeekToken(token.attrs.start as number)
          }
          // A click inside a commented range selects that comment.
          const overlay = overlaysKey.getState(view.state)?.overlay
          if (!overlay) return false
          const words = wordRanges(view.state.doc)
          const byId = new Map(words.map((w) => [w.id, w]))
          const hit = overlay.comments.find((c) => {
            const s = byId.get(c.startTokenId)
            const e = byId.get(c.endTokenId)
            return s && e && pos >= s.from && pos <= e.to
          })
          useCommentsStore.getState().select(hit?.id ?? null)
          return false
        },
      },
      onCreate: () => performance.mark('transcript-editor:ready'),
      onSelectionUpdate: ({ editor }) => syncSelectionToStore(editor),
      onUpdate: ({ editor, transaction }) => {
        lastDoc.current = editor.state.doc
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
  // double-mount destroys the first instance after the second is created).
  useEffect(() => {
    editorRef.current = editor
  }, [editor])

  // Save what's pending when leaving: unmounting (in-app navigation) sends it
  // from the last known document; closing or reloading the tab asks first.
  useEffect(() => {
    function beforeUnload(e: BeforeUnloadEvent) {
      if (pending.current.size === 0 && !isDirty()) return
      flush()
      e.preventDefault()
    }
    function online() {
      if (failed.current.size > 0) retryNow()
    }
    window.addEventListener('beforeunload', beforeUnload)
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('beforeunload', beforeUnload)
      window.removeEventListener('online', online)
      if (timer.current) clearTimeout(timer.current)
      flush(lastDoc.current)
      unmounted.current = true
      cancelRetry(true)
    }
    // Mount/unmount only: the handlers read refs.
  }, [])

  // The project role (and so `canEdit`) loads after the editor is created.
  useEffect(() => {
    const editable = canEdit && !offline.current
    if (editor && editor.isEditable !== editable) editor.setEditable(editable)
  }, [editor, canEdit])

  // ----- overlays ------------------------------------------------------------

  const autoFollow = usePlaybackStore((s) => s.autoFollow)
  const setAutoFollow = usePlaybackStore((s) => s.setAutoFollow)
  useEffect(() => {
    if (!editor) return
    pluginMetas.current.time = currentTime
    editor.view.dispatch(editor.state.tr.setMeta(nowPlayingKey, currentTime))
    if (!autoFollow || editor.isFocused) return
    const el = scrollRef.current?.querySelector('[data-now-playing]')
    const box = scrollRef.current?.getBoundingClientRect()
    if (!el || !box) return
    const r = el.getBoundingClientRect()
    if (r.top < box.top || r.bottom > box.bottom) el.scrollIntoView({ block: 'center' })
  }, [editor, currentTime, autoFollow])

  const speakerNames = useMemo(
    () => new Map((speakers ?? []).map((s) => [s.id, speakerLabel(s)])),
    [speakers],
  )
  const changeBlockSpeakerRef = useRef(changeBlockSpeaker)
  changeBlockSpeakerRef.current = changeBlockSpeaker
  useEffect(() => {
    if (!editor) return
    const meta = {
      names: speakerNames,
      options: (speakers ?? []).map((s) => ({ id: s.id, label: speakerLabel(s) })),
      editable: canEdit,
      onChange: (offset: number, id: string | null) => changeBlockSpeakerRef.current(offset, id),
    }
    pluginMetas.current.speakers = meta
    editor.view.dispatch(editor.state.tr.setMeta(speakerLabelsKey, meta))
  }, [editor, speakerNames, speakers, canEdit])

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [currentMatch, setCurrentMatch] = useState(0)
  const selectedCommentId = useCommentsStore((s) => s.hoveredId ?? s.selectedId)
  const commentRanges = useMemo(
    () =>
      (comments ?? []).flatMap((c) => {
        const anchor = transcriptAnchor(c)
        return anchor && anchor.transcript_id === transcript.id
          ? [
              {
                id: c.id,
                startTokenId: anchor.start_token_id,
                endTokenId: anchor.end_token_id,
                resolved: c.resolved,
              },
            ]
          : []
      }),
    [comments, transcript.id],
  )
  useEffect(() => {
    if (!editor) return
    const meta = {
      comments: commentRanges,
      activeCommentId: selectedCommentId,
      searchQuery: searchOpen ? searchQuery : '',
      currentMatch,
    }
    pluginMetas.current.overlays = meta
    editor.view.dispatch(editor.state.tr.setMeta(overlaysKey, meta))
    if (searchOpen && searchQuery) {
      scrollRef.current?.querySelector('[data-current-match]')?.scrollIntoView({ block: 'center' })
    }
  }, [editor, commentRanges, selectedCommentId, searchOpen, searchQuery, currentMatch])
  const matchCount = useEditorState({
    editor,
    selector: ({ editor }) =>
      editor ? (overlaysKey.getState(editor.state)?.matches.length ?? 0) : 0,
  })
  function stepMatch(delta: number) {
    if (!matchCount) return
    setCurrentMatch((i) => (i + delta + matchCount) % matchCount)
  }

  // ----- shared selection ----------------------------------------------------

  // The editor's word selection is mirrored into `useSelectionStore` (the
  // waveform's in/out markers and other panels read it), and a range set
  // from outside (search/chat navigation) is shown as the editor selection.
  const lastSyncedRange = useRef<string | null>(null)
  function syncSelectionToStore(editor: Editor) {
    const { from, to, empty } = editor.state.selection
    const store = useSelectionStore.getState()
    if (empty) {
      // Only clear what this editor put there, not a range set from outside.
      if (lastSyncedRange.current && store.range?.transcriptId === transcript.id) store.clear()
      lastSyncedRange.current = null
      return
    }
    const words = wordsIn(editor, from, to)
    if (words.length === 0) return
    const key = `${words[0].id}:${words[words.length - 1].id}`
    if (key === lastSyncedRange.current) return
    lastSyncedRange.current = key
    store.setRange(transcript.id, words[0].id, words[words.length - 1].id)
  }

  const storeRange = useSelectionStore((s) => s.range)
  useEffect(() => {
    if (!editor || !storeRange || storeRange.transcriptId !== transcript.id) return
    const key = `${storeRange.anchorTokenId}:${storeRange.focusTokenId}`
    if (key === lastSyncedRange.current) return
    const byId = new Map(wordRanges(editor.state.doc).map((w) => [w.id, w]))
    const a = byId.get(storeRange.anchorTokenId)
    const b = byId.get(storeRange.focusTokenId)
    if (!a || !b) return
    lastSyncedRange.current = key
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, Math.min(a.from, b.from), Math.max(a.to, b.to)),
      ),
    )
    scrollRef.current
      ?.querySelector(`[data-token-id="${storeRange.anchorTokenId}"]`)
      ?.scrollIntoView({ block: 'center' })
  }, [editor, storeRange, transcript.id])

  // A comments-panel "jump to range": select and reveal it.
  const revealRequest = useSelectionStore((s) => s.revealRequest)
  useEffect(() => {
    if (!editor || !revealRequest || revealRequest.transcriptId !== transcript.id) return
    const range = useSelectionStore.getState().range
    const words = wordRanges(editor.state.doc)
    const byId = new Map(words.map((w) => [w.id, w]))
    const target = byId.get(revealRequest.tokenId)
    if (!target) return
    let from = target.from
    let to = target.to
    if (range && range.transcriptId === transcript.id) {
      const a = byId.get(range.anchorTokenId)
      const b = byId.get(range.focusTokenId)
      if (a && b) {
        from = Math.min(a.from, b.from)
        to = Math.max(a.to, b.to)
      }
    }
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
    )
    scrollRef.current
      ?.querySelector(`[data-token-id="${revealRequest.tokenId}"]`)
      ?.scrollIntoView({ block: 'center' })
  }, [editor, revealRequest, transcript.id])

  // ----- selection popup -----------------------------------------------------

  const selection = useEditorState<SelectionInfo | null>({
    editor,
    selector: ({ editor }) => {
      if (!editor) return null
      const { from, to, empty } = editor.state.selection
      if (empty) return null
      const words = wordsIn(editor, from, to)
      if (words.length === 0) return null
      return { from, to, text: normalizeText(editor.state.doc.textBetween(from, to, ' ')), words }
    },
  })
  const [commentDraft, setCommentDraft] = useState<string | null>(null)
  const [speakerPick, setSpeakerPick] = useState(false)
  // The name typed for a new speaker, while the picker's "New speaker…"
  // field is open.
  const [speakerDraft, setSpeakerDraft] = useState<string | null>(null)
  const createComment = useCreateComment(transcript.id)
  const queueInsert = useDocumentPanelStore((s) => s.queueInsert)

  /** The selection's first/last token after saving pending text, so actions
   * that anchor to token ids never use a word that isn't saved yet. */
  async function savedSelectionEnds() {
    if (!(await saveAll())) return null
    const editor = editorRef.current
    if (!editor) return null
    const { from, to } = editor.state.selection
    const words = wordsIn(editor, from, to)
    return words.length ? { first: words[0], last: words[words.length - 1], words } : null
  }

  const allHighlighted = useEditorState({
    editor,
    selector: ({ editor }) => {
      if (!editor || editor.state.selection.empty) return false
      const { from, to } = editor.state.selection
      let all = true
      let any = false
      editor.state.doc.nodesBetween(from, to, (node) => {
        const mark = node.marks.find((m) => m.type.name === 'token')
        if (!node.isText || !mark) return
        any = true
        if (!mark.attrs.highlighted) all = false
      })
      return any && all
    },
  })

  /** Sets each listed word's highlight flag, wherever the word is now
   * (positions can shift while a request is out). */
  function markHighlighted(flags: Map<string, boolean>) {
    const editor = editorRef.current
    if (!editor || editor.isDestroyed) return
    const tokenType = editor.schema.marks.token
    const tr = editor.state.tr
    for (const w of wordRanges(editor.state.doc)) {
      const on = flags.get(w.id)
      if (on === undefined) continue
      const mark = editor.state.doc.nodeAt(w.from)?.marks.find((m) => m.type === tokenType)
      if (!mark || mark.attrs.highlighted === on) continue
      tr.removeMark(w.from, w.to, tokenType)
      tr.addMark(w.from, w.to, tokenType.create({ ...mark.attrs, highlighted: on }))
    }
    tr.setMeta('addToHistory', false).setMeta(FROM_SERVER, true).setMeta(REINDEX_META, true)
    editor.view.dispatch(tr)
  }

  /** Optimistic: the words change at once, in one request for the whole
   * selection. The server applies it to every word or to none, so a refusal
   * puts each word back as it was, with a banner saying so. */
  async function toggleHighlight() {
    const ends = await savedSelectionEnds()
    const editor = editorRef.current
    if (!ends || !editor) return
    const next = !allHighlighted
    const before = new Map(
      ends.words.map((w) => {
        const mark = editor.state.doc.nodeAt(w.from)?.marks.find((m) => m.type.name === 'token')
        return [w.id, Boolean(mark?.attrs.highlighted)]
      }),
    )
    const after = new Map(ends.words.map((w) => [w.id, next]))
    markHighlighted(after)
    try {
      await callbacks.current.setHighlight({
        startTokenId: ends.first.id,
        endTokenId: ends.last.id,
        isHighlighted: next,
      })
      // Re-applied: a save landing meanwhile rebuilds marks from its
      // (pre-highlight) response.
      markHighlighted(after)
    } catch {
      markHighlighted(before)
      setProblem({ kind: 'highlight' })
    }
  }

  /** Updates the listed words' timing marks wherever the words are now. */
  function applyTimings(tokens: Token[]) {
    const editor = editorRef.current
    if (!editor || editor.isDestroyed) return
    const byId = new Map(tokens.map((t) => [t.id, t]))
    const tokenType = editor.schema.marks.token
    const tr = editor.state.tr
    for (const w of wordRanges(editor.state.doc)) {
      const token = byId.get(w.id)
      if (!token) continue
      const mark = editor.state.doc.nodeAt(w.from)?.marks.find((m) => m.type === tokenType)
      if (!mark) continue
      tr.removeMark(w.from, w.to, tokenType)
      tr.addMark(
        w.from,
        w.to,
        tokenType.create({
          ...mark.attrs,
          start: token.start_time,
          end: token.end_time,
          estimated: token.timing_source === 'estimated',
        }),
      )
    }
    tr.setMeta('addToHistory', false).setMeta(FROM_SERVER, true).setMeta(REINDEX_META, true)
    editor.view.dispatch(tr)
  }

  /** Sets the start of the selection's first word (or the end of its last)
   * to the playhead; with no selection, of the word at the cursor. The
   * server also re-estimates the typed words around it. */
  async function setTimingAtPlayhead(edge: 'start' | 'end') {
    const time = callbacks.current.playhead()
    if (!(await saveAll())) return
    const editor = editorRef.current
    if (!editor) return
    const { from, to, empty } = editor.state.selection
    const words = empty
      ? wordRanges(editor.state.doc).filter((w) => w.from <= from && from <= w.to)
      : wordsIn(editor, from, to)
    const word = edge === 'start' ? words[0] : words[words.length - 1]
    if (!word) return
    try {
      const tokens = await callbacks.current.setTiming(
        word.id,
        edge === 'start' ? { start_time: time } : { end_time: time },
      )
      applyTimings(tokens)
    } catch {
      setProblem({ kind: 'timing' })
    }
  }
  const timingRef = useRef(setTimingAtPlayhead)
  timingRef.current = setTimingAtPlayhead

  function clearSelection() {
    const editor = editorRef.current
    if (!editor) return
    const { to } = editor.state.selection
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, to)))
    setCommentDraft(null)
    setSpeakerPick(false)
    setSpeakerDraft(null)
  }

  const actions: ToolbarAction[] = []
  if (selection) {
    const first = selection.words[0]
    const last = selection.words[selection.words.length - 1]
    actions.push(
      {
        id: 'play',
        icon: PlayIcon,
        label: 'Play selection',
        variant: 'primary',
        onClick: () => onPlaySelection(first.start, last.end),
      },
      {
        id: 'copy',
        icon: CopyIcon,
        label: 'Copy',
        onClick: () => void navigator.clipboard?.writeText(selection.text),
      },
    )
    if (canEdit) {
      actions.push(
        {
          id: 'highlight',
          icon: HighlighterIcon,
          label: allHighlighted ? 'Remove highlight' : 'Highlight',
          variant: 'highlighted',
          active: allHighlighted,
          onClick: () => void toggleHighlight(),
        },
        {
          id: 'comment',
          icon: CommentIcon,
          label: 'Comment',
          variant: 'highlight',
          onClick: () => setCommentDraft(''),
        },
        {
          id: 'add-to-document',
          icon: DocumentIcon,
          label: 'Add to Document',
          onClick: () =>
            void savedSelectionEnds().then((ends) => {
              if (!ends) return
              queueInsert({
                transcriptId: transcript.id,
                videoId,
                startTokenId: ends.first.id,
                endTokenId: ends.last.id,
              })
              clearSelection()
            }),
        },
        {
          id: 'set-start',
          icon: SetStartIcon,
          label: 'Start at playhead (Alt+I)',
          onClick: () => void setTimingAtPlayhead('start'),
        },
        {
          id: 'set-end',
          icon: SetEndIcon,
          label: 'End at playhead (Alt+O)',
          onClick: () => void setTimingAtPlayhead('end'),
        },
      )
      if (speakers && (speakers.length > 0 || createSpeaker)) {
        actions.push({
          id: 'change-speaker',
          icon: SpeakerIcon,
          label: 'Change speaker…',
          onClick: () => setSpeakerPick(true),
        })
      }
    }
  }

  async function confirmComment() {
    if (!commentDraft?.trim()) return
    const ends = await savedSelectionEnds()
    if (!ends) return
    createComment.mutate({
      startTokenId: ends.first.id,
      endTokenId: ends.last.id,
      text: commentDraft.trim(),
    })
    clearSelection()
  }

  /** Creates the speaker named in the picker, then credits the selection to
   * them — they appear in the speaker bar, renamable like any other. */
  async function addSpeaker() {
    const name = speakerDraft?.trim()
    if (!name || !createSpeaker) return
    setSpeakerDraft(null)
    setSpeakerPick(false)
    let speaker: Speaker
    try {
      speaker = await createSpeaker(name)
    } catch {
      setProblem({ kind: 'speaker' })
      return
    }
    assignSpeaker(speaker.id)
  }

  function assignSpeaker(speakerId: string | null) {
    setSpeakerPick(false)
    void structural(async () => {
      const editor = editorRef.current!
      const { from, to } = editor.state.selection
      const words = wordsIn(editor, from, to)
      if (words.length === 0) return
      const all = wordRanges(editor.state.doc)
      const last = words[words.length - 1]
      const after = all[all.findIndex((w) => w.id === last.id) + 1]
      const splits = await reassignRangeSpeaker(
        layoutOf(editor.state.doc),
        { startTokenId: words[0].id, endTokenId: last.id, speakerId },
        callbacks.current.segmentApi,
      )
      const keys: [string, string] = [nextKey(), nextKey()]
      return {
        kind: 'local',
        apply: (state) =>
          setRangeSpeaker(
            state,
            { startTokenId: words[0].id, endTokenId: last.id, afterTokenId: after?.id ?? null },
            speakerId,
            splits,
            keys,
          ),
      }
    })
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-glass-line px-4 py-1.5 text-small text-text-muted">
        {searchOpen ? (
          <div className="flex flex-1 items-center gap-1">
            <SearchIcon className="h-4 w-4 shrink-0" />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                setCurrentMatch(0)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') stepMatch(e.shiftKey ? -1 : 1)
                if (e.key === 'Escape') setSearchOpen(false)
              }}
              placeholder="Find in transcript…"
              className="min-w-0 flex-1 rounded-lg border border-glass-line bg-glass px-2 py-1 text-text"
            />
            <span className="shrink-0 font-mono">
              {searchQuery ? `${matchCount ? currentMatch + 1 : 0}/${matchCount}` : ''}
            </span>
            <button
              type="button"
              aria-label="Previous match"
              onClick={() => stepMatch(-1)}
              className="rounded-lg p-1 hover:bg-glass"
            >
              <ChevronUpIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="Next match"
              onClick={() => stepMatch(1)}
              className="rounded-lg p-1 hover:bg-glass"
            >
              <ChevronDownIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="Close search"
              onClick={() => setSearchOpen(false)}
              className="rounded-lg p-1 hover:bg-glass"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              aria-label="Search transcript"
              onClick={() => setSearchOpen(true)}
              className="rounded-lg p-1 hover:bg-glass"
            >
              <SearchIcon className="h-4 w-4" />
            </button>
          </>
        )}
        <label className="ml-auto flex items-center gap-2">
          <input
            type="checkbox"
            checked={autoFollow}
            onChange={(e) => setAutoFollow(e.target.checked)}
            className="accent-brand"
          />
          Auto-follow
        </label>
        <span data-testid="save-status">
          {status === 'saving'
            ? 'Saving…'
            : status === 'working'
              ? 'Updating…'
              : status === 'error'
                ? saveError?.retryable && !saveError.stalled
                  ? 'Not saved, retrying…'
                  : 'Not saved'
                : 'Saved'}
        </span>
      </div>
      <EditorAlert
        saveError={saveError}
        problem={problem}
        onRetry={retryNow}
        onReload={() => void recoverFromServer(null)}
        onDismiss={() => setProblem(null)}
      />
      {/* Click a speaker to rename it everywhere it's credited. */}
      <SpeakerBar videoId={videoId} speakers={speakers ?? []} canEdit={canEdit} />
      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        <EditorContent editor={editor} />
      </div>
      {editor && (
        <BubbleMenu
          editor={editor}
          shouldShow={({ state }) => !state.selection.empty}
          options={{ strategy: 'fixed', shift: { padding: 8 } }}
          appendTo={() => document.body}
          className="overflow-hidden rounded-lg border border-border bg-surface shadow-lg"
        >
          {selection &&
            (commentDraft !== null ? (
              <SelectionToolbar
                mode="draft"
                draft={{
                  label: 'Comment:',
                  value: commentDraft,
                  onChange: setCommentDraft,
                  onConfirm: () => void confirmComment(),
                  onCancel: () => setCommentDraft(null),
                  accentClass: 'border-warning-subtle bg-warning-subtle',
                  inputAccentClass: 'border-warning',
                }}
              />
            ) : speakerDraft !== null ? (
              <SelectionToolbar
                mode="draft"
                draft={{
                  label: 'New speaker:',
                  value: speakerDraft,
                  placeholder: 'Name',
                  onChange: setSpeakerDraft,
                  onConfirm: () => void addSpeaker(),
                  onCancel: () => setSpeakerDraft(null),
                }}
              />
            ) : speakerPick ? (
              <div
                role="group"
                aria-label="Choose speaker"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setSpeakerPick(false)
                }}
                className="flex flex-wrap items-center gap-2 border-b border-brand-subtle bg-brand-subtle px-4 py-2 text-small text-text-muted"
              >
                <span>Speaker:</span>
                {(speakers ?? []).map((speaker) => (
                  <button
                    key={speaker.id}
                    type="button"
                    onClick={() => assignSpeaker(speaker.id)}
                    className="rounded-lg border border-border bg-surface px-2 py-1 text-text hover:bg-surface-raised"
                  >
                    {speakerLabel(speaker)}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => assignSpeaker(null)}
                  className="rounded-lg border border-border bg-surface px-2 py-1 text-text hover:bg-surface-raised"
                >
                  Unknown speaker
                </button>
                {createSpeaker && (
                  <button
                    type="button"
                    onClick={() => setSpeakerDraft('')}
                    className="rounded-lg border border-border bg-surface px-2 py-1 text-text hover:bg-surface-raised"
                  >
                    New speaker…
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSpeakerPick(false)}
                  className="rounded-lg px-2 py-1 hover:bg-surface-raised"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <SelectionToolbar
                mode="actions"
                summary={{
                  text: selection.text,
                  timecode: `${formatTime(selection.words[0].start)} – ${formatTime(
                    selection.words[selection.words.length - 1].end,
                  )}`,
                }}
                actions={actions}
                onClear={clearSelection}
              />
            ))}
        </BubbleMenu>
      )}
    </div>
  )
}

/** The banner for a failed write: what went wrong, and the one action that
 * fixes it. A locked editor comes first, then a failed text save: unsaved
 * words matter most. */
function EditorAlert({
  saveError,
  problem,
  onRetry,
  onReload,
  onDismiss,
}: {
  saveError: SaveError | null
  problem: Problem | null
  onRetry: () => void
  onReload: () => void
  onDismiss: () => void
}) {
  let message: string
  let action: { label: string; onClick: () => void }
  if (problem?.kind === 'offline') {
    message = "Couldn't load the transcript from the server. Reload the page to continue."
    action = { label: 'Reload page', onClick: () => window.location.reload() }
  } else if (saveError?.stalled) {
    message =
      "The server keeps failing to save your latest edits. They're still here; try again in a moment, and copy them somewhere safe before reloading."
    action = { label: 'Try again', onClick: onRetry }
  } else if (saveError?.retryable) {
    message =
      "Couldn't save your latest edits. They're still here, and saving will retry automatically."
    action = { label: 'Retry now', onClick: onRetry }
  } else if (saveError) {
    message =
      'The server rejected an edit. Reload the transcript to continue; unsaved text will be lost.'
    action = { label: 'Reload transcript', onClick: onReload }
  } else if (problem?.kind === 'reloaded') {
    message = "That change couldn't be completed, so the transcript was reloaded from the server."
    action = { label: 'Dismiss', onClick: onDismiss }
  } else if (problem?.kind === 'timing') {
    message = "The word's timing couldn't be saved, so it was left as it was."
    action = { label: 'Dismiss', onClick: onDismiss }
  } else if (problem?.kind === 'speaker') {
    message = "The new speaker couldn't be added, so the words kept their speaker."
    action = { label: 'Dismiss', onClick: onDismiss }
  } else if (problem?.kind === 'highlight') {
    message = "The highlight couldn't be saved, so the words were left as they were."
    action = { label: 'Dismiss', onClick: onDismiss }
  } else {
    return null
  }
  return (
    <div
      role="alert"
      className="flex items-center gap-3 border-b border-danger bg-danger-subtle px-4 py-2 text-small text-danger-text"
    >
      <span className="flex-1">{message}</span>
      <Button size="sm" variant="secondary" onClick={action.onClick}>
        {action.label}
      </Button>
    </div>
  )
}
