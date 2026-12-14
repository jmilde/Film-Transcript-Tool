import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { usePlaybackStore } from '../../store/playback'
import { useSelectionStore } from '../../store/selection'
import { useCommentsStore } from '../../store/comments'
import {
  useDeleteTokens,
  useEditToken,
  useHighlightTokens,
  useReplaceRange,
  useSplitToken,
} from '../../api/hooks/useTokens'
import { transcriptAnchor, useCreateComment } from '../../api/hooks/useComments'
import { useDocumentPanelStore } from '../../store/documentPanel'
import { clipBlockMarkerHtml, writeClipToClipboard } from '../documents/clipClipboard'
import { findActiveTokenId } from './activeToken'
import {
  buildTranscriptRows,
  type SpeakerGroup,
  type TranscriptRow as RowData,
} from './transcriptRows'
import { TranscriptRow } from './TranscriptRow'
import { speakerLabel } from './speakerLabel'
import { SpeakerBar } from './SpeakerBar'
import { formatTime } from '../player/format'
import { SelectionToolbar } from '../toolbar/SelectionToolbar'
import {
  ChevronDown as ChevronDownIcon,
  ChevronUp as ChevronUpIcon,
  X as CloseIcon,
  MessageSquare as CommentIcon,
  Copy as CopyIcon,
  FileText as DocumentIcon,
  Pencil as EditIcon,
  Highlighter as HighlighterIcon,
  Pilcrow as ParagraphIcon,
  Play as PlayIcon,
  Search as SearchIcon,
  UserRound as SpeakerIcon,
} from 'lucide-react'
import type { ToolbarAction } from '../toolbar/SelectionToolbar'
import type { Speaker } from '../../api/hooks/useSpeakers'
import {
  useInsertParagraphBreak,
  useReassignRangeSpeaker,
  useReassignSegmentSpeaker,
  useRemoveParagraphBreak,
} from '../../api/hooks/useTranscripts'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'
import type { Comment } from '../../api/hooks/useComments'

interface TranscriptViewerProps {
  transcript: Transcript | undefined
  speakers: Speaker[] | undefined
  comments?: Comment[] | undefined
  isLoading: boolean
  onSeekToken: (seconds: number) => void
  onPlaySelection: (startTime: number, endTime: number) => void
  /** Seeks to and plays from a point with no stop time — a double-clicked
   * token's action, distinct from `onSeekToken` (seek only, no play) and
   * `onPlaySelection` (plays a bounded range then pauses). */
  onPlayFrom: (seconds: number) => void
  /** Whether the caller's project role allows editing (editor/owner) — a
   * viewer can still watch, select, and copy, but not edit/delete/merge/split
   * tokens or comment. */
  canEdit: boolean
  /** The video this transcript belongs to — needed to anchor an inserted
   * clip block to a video, not just a transcript. */
  videoId: string
}

/** Initial height guess for a virtualized row, corrected after mount by the
 * virtualizer's real `measureElement` reading — text-wrap variability means
 * this only has to be in the right ballpark, not exact. */
function estimateRowSize(row: RowData): number {
  if (row.kind === 'header') return 28
  const chars = row.tokens.reduce((n, t) => n + t.text.length + 1, 0)
  const CHARS_PER_LINE = 90
  const LINE_HEIGHT = 26
  const TIMECODE_LINE = 20
  return TIMECODE_LINE + Math.ceil(chars / CHARS_PER_LINE) * LINE_HEIGHT
}

/**
 * Renders a transcript's segments/speakers/tokens, highlighting the token
 * matching the current playback time and (when auto-follow is on) scrolling
 * it into view. Consecutive segments spoken by the same speaker are grouped
 * under a single speaker header, matching how the transcript reads out loud.
 * A plain click on a token edits its text inline for an editor (clearing it
 * deletes the token, typing a space splits it into multiple tokens) or seeks
 * the video there for a viewer; double-clicking always seeks and plays from
 * that point instead, for both roles. Dragging across tokens selects a
 * range, showing its text/timecodes and play/copy/edit/comment actions —
 * there is no separate delete action; clearing the Edit draft to empty text
 * deletes the whole selection, the same "clear it to delete it" rule the
 * single-token edit already uses. Ranges covered by a comment are underlined
 * (violet while unresolved, gray once resolved). An inline search finds and
 * steps through matches in this transcript.
 *
 * Long transcripts (a 2-hour video can run 15k+ tokens) are virtualized at
 * the chunk level (`transcriptRows.ts`'s ~30–45s chunks, the same unit
 * `chunkTokens` already produced) via `@tanstack/react-virtual`, with token
 * rendering extracted into a memoized `TranscriptRow` — otherwise every
 * drag-select `mouseenter`, every playback tick, and every keystroke in a
 * draft re-renders the entire transcript. A handful of rows are always kept
 * mounted regardless of scroll position (`pinnedRowIndices`, via the
 * virtualizer's `rangeExtractor`) — the active/playing token, the current
 * search match, both selection endpoints, the token being edited, and a
 * comment-panel "jump to range" target — so scroll-to-token and the
 * selection popup's position never have to wait on a mount.
 */
export function TranscriptViewer({
  transcript,
  speakers,
  comments,
  isLoading,
  onSeekToken,
  onPlaySelection,
  onPlayFrom,
  canEdit,
  videoId,
}: TranscriptViewerProps) {
  const currentTime = usePlaybackStore((s) => s.currentTime)
  const autoFollow = usePlaybackStore((s) => s.autoFollow)
  const setAutoFollow = usePlaybackStore((s) => s.setAutoFollow)

  const selectionRange = useSelectionStore((s) => s.range)
  const startSelection = useSelectionStore((s) => s.start)
  const extendSelection = useSelectionStore((s) => s.extend)
  const finishSelection = useSelectionStore((s) => s.finish)
  const clearSelection = useSelectionStore((s) => s.clear)
  const setSelectionRange = useSelectionStore((s) => s.setRange)
  const revealRequest = useSelectionStore((s) => s.revealRequest)
  const queueInsert = useDocumentPanelStore((s) => s.queueInsert)
  const selectComment = useCommentsStore((s) => s.select)

  const transcriptId = transcript?.id ?? ''
  const editToken = useEditToken(transcriptId)
  const deleteTokens = useDeleteTokens(transcriptId)
  const replaceRange = useReplaceRange(transcriptId)
  const splitToken = useSplitToken(transcriptId)
  const highlightTokens = useHighlightTokens(transcriptId)
  const reassignSegmentSpeaker = useReassignSegmentSpeaker(transcriptId)
  const insertParagraphBreak = useInsertParagraphBreak(transcriptId)
  const removeParagraphBreak = useRemoveParagraphBreak(transcriptId)
  const reassignRangeSpeaker = useReassignRangeSpeaker(transcript)
  const createComment = useCreateComment(transcriptId)

  const [editingTokenId, setEditingTokenId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [mergeDraft, setMergeDraft] = useState<string | null>(null)
  const [commentDraft, setCommentDraft] = useState<string | null>(null)
  // The selection (`lo-hi`) the "Change speaker" picker was opened for, so it
  // closes by itself as soon as the selection changes.
  const [speakerPickFor, setSpeakerPickFor] = useState<string | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [matchIndex, setMatchIndex] = useState(0)

  const speakerNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const speaker of speakers ?? []) {
      map.set(speaker.id, speakerLabel(speaker))
    }
    return map
  }, [speakers])

  const activeTokenId = useMemo(
    () => (transcript ? findActiveTokenId(transcript.segments, currentTime) : null),
    [transcript, currentTime],
  )

  const flatTokens = useMemo<Token[]>(
    () => transcript?.segments.flatMap((segment) => segment.tokens) ?? [],
    [transcript],
  )
  const tokenIndex = useMemo(() => {
    const map = new Map<string, number>()
    flatTokens.forEach((token, i) => map.set(token.id, i))
    return map
  }, [flatTokens])

  // Consecutive segments spoken by the same speaker are shown as one block
  // with a single speaker header, rather than repeating it per segment.
  const speakerGroups = useMemo<SpeakerGroup[]>(() => {
    if (!transcript) return []
    const groups: SpeakerGroup[] = []
    for (const segment of transcript.segments) {
      const last = groups[groups.length - 1]
      if (last && last.speakerId === segment.speaker_id) {
        last.tokens.push(...segment.tokens)
        last.segmentIds.push(segment.id)
      } else {
        groups.push({
          key: segment.id,
          speakerId: segment.speaker_id,
          segmentIds: [segment.id],
          tokens: [...segment.tokens],
        })
      }
    }
    return groups
  }, [transcript])

  const paragraphStarts = useMemo(
    () => new Set(transcript?.segments.filter((s) => s.starts_paragraph).map((s) => s.id) ?? []),
    [transcript],
  )

  const { rows, tokenRowIndex } = useMemo(
    () => buildTranscriptRows(speakerGroups, tokenIndex, paragraphStarts),
    [speakerGroups, tokenIndex, paragraphStarts],
  )

  const selectionIndexRange = useMemo(() => {
    if (!transcript || !selectionRange || selectionRange.transcriptId !== transcript.id) {
      return null
    }
    const a = tokenIndex.get(selectionRange.anchorTokenId)
    const b = tokenIndex.get(selectionRange.focusTokenId)
    if (a === undefined || b === undefined) return null
    return a <= b ? { lo: a, hi: b } : { lo: b, hi: a }
  }, [transcript, selectionRange, tokenIndex])

  const selectedTokens = useMemo(
    () =>
      selectionIndexRange
        ? flatTokens.slice(selectionIndexRange.lo, selectionIndexRange.hi + 1)
        : [],
    [selectionIndexRange, flatTokens],
  )

  const selectionInfo = useMemo(() => {
    if (selectedTokens.length < 2) return null
    return {
      text: selectedTokens.map((t) => t.text).join(' '),
      startTime: selectedTokens[0].start_time,
      endTime: selectedTokens[selectedTokens.length - 1].end_time,
    }
  }, [selectedTokens])

  const selectionKey = selectionIndexRange
    ? `${selectionIndexRange.lo}-${selectionIndexRange.hi}`
    : null
  const speakerPickOpen = speakerPickFor !== null && speakerPickFor === selectionKey

  // "New paragraph here" is offered unless the selection's first token already
  // begins a displayed paragraph (any kind: speaker change, user break, or
  // automatic chunk).
  const selectionStartSegment = useMemo(() => {
    const first = selectedTokens[0]
    if (!transcript || !first) return null
    return transcript.segments.find((s) => s.id === first.segment_id) ?? null
  }, [transcript, selectedTokens])
  const firstSelectedRow =
    selectedTokens[0] !== undefined
      ? rows[tokenRowIndex.get(selectedTokens[0].id) ?? -1]
      : undefined
  const canBreakParagraph =
    canEdit &&
    selectionStartSegment !== null &&
    firstSelectedRow?.kind === 'chunk' &&
    firstSelectedRow.tokens[0].id !== selectedTokens[0]?.id

  // Which tokens fall inside a comment's anchored range, and whether the
  // "strongest" (most recently unresolved) covering comment is resolved —
  // drives the underline shown under commented text.
  const commentedTokenInfo = useMemo(() => {
    const map = new Map<string, { resolved: boolean }>()
    for (const comment of comments ?? []) {
      const anchor = transcriptAnchor(comment)
      if (!anchor) continue
      const a = tokenIndex.get(anchor.start_token_id)
      const b = tokenIndex.get(anchor.end_token_id)
      if (a === undefined || b === undefined) continue
      const [lo, hi] = a <= b ? [a, b] : [b, a]
      for (let i = lo; i <= hi; i++) {
        const token = flatTokens[i]
        const existing = map.get(token.id)
        if (!existing || (existing.resolved && !comment.resolved)) {
          map.set(token.id, { resolved: comment.resolved })
        }
      }
    }
    return map
  }, [comments, tokenIndex, flatTokens])

  // Reverse lookup from a token to whichever comment's range covers it —
  // needed to select/highlight that comment (in `CommentsPanel`) when the
  // token itself is clicked, the same "click a commented span to highlight
  // its comment" behavior `DocumentEditor` has for document comments.
  const commentIdByTokenId = useMemo(() => {
    const map = new Map<string, string>()
    for (const comment of comments ?? []) {
      const anchor = transcriptAnchor(comment)
      if (!anchor) continue
      const a = tokenIndex.get(anchor.start_token_id)
      const b = tokenIndex.get(anchor.end_token_id)
      if (a === undefined || b === undefined) continue
      const [lo, hi] = a <= b ? [a, b] : [b, a]
      for (let i = lo; i <= hi; i++) map.set(flatTokens[i].id, comment.id)
    }
    return map
  }, [comments, tokenIndex, flatTokens])

  // Tokens matching the in-transcript search query, in transcript order.
  const searchMatches = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return []
    return flatTokens.filter((t) => t.text.toLowerCase().includes(query))
  }, [flatTokens, searchQuery])
  const matchIds = useMemo(() => new Set(searchMatches.map((t) => t.id)), [searchMatches])
  const currentMatch =
    searchMatches.length > 0 ? searchMatches[matchIndex % searchMatches.length] : null

  useEffect(() => setMatchIndex(0), [searchQuery])

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)
  const POPUP_EDGE = 8
  const [popupAnchor, setPopupAnchor] = useState<{
    top: number
    anchorX: number
    placement: 'above' | 'below' | 'top'
  } | null>(null)
  // The popup's real rendered width, measured below — starts at a rough
  // guess so the very first paint of a brand new popup has something to
  // clamp against before it has actually mounted.
  const [popupWidth, setPopupWidth] = useState(320)

  // Row indices that must always be kept mounted regardless of scroll
  // position — see the component docstring. Each is `null` when nothing
  // currently needs that pin.
  const activeRowIndex = activeTokenId !== null ? (tokenRowIndex.get(activeTokenId) ?? null) : null
  const currentMatchRowIndex = currentMatch ? (tokenRowIndex.get(currentMatch.id) ?? null) : null
  const editingTokenRowIndex =
    editingTokenId !== null ? (tokenRowIndex.get(editingTokenId) ?? null) : null
  const selectionStartRowIndex =
    selectedTokens.length > 0 ? (tokenRowIndex.get(selectedTokens[0].id) ?? null) : null
  const selectionEndRowIndex =
    selectedTokens.length > 0
      ? (tokenRowIndex.get(selectedTokens[selectedTokens.length - 1].id) ?? null)
      : null

  const pinnedRowIndices = useMemo(() => {
    const pins = new Set<number>()
    if (activeRowIndex !== null) pins.add(activeRowIndex)
    if (currentMatchRowIndex !== null) pins.add(currentMatchRowIndex)
    if (editingTokenRowIndex !== null) pins.add(editingTokenRowIndex)
    if (selectionStartRowIndex !== null) pins.add(selectionStartRowIndex)
    if (selectionEndRowIndex !== null) pins.add(selectionEndRowIndex)
    if (revealRequest && transcript && revealRequest.transcriptId === transcript.id) {
      const r = tokenRowIndex.get(revealRequest.tokenId)
      if (r !== undefined) pins.add(r)
    }
    return pins
  }, [
    activeRowIndex,
    currentMatchRowIndex,
    editingTokenRowIndex,
    selectionStartRowIndex,
    selectionEndRowIndex,
    revealRequest,
    transcript,
    tokenRowIndex,
  ])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (i) => estimateRowSize(rows[i]),
    getItemKey: (i) => rows[i].key,
    overscan: 3,
    paddingStart: 16,
    paddingEnd: 16,
    rangeExtractor: (range) => {
      const next = new Set(defaultRangeExtractor(range))
      for (const i of pinnedRowIndices) next.add(i)
      return [...next].sort((a, b) => a - b)
    },
  })

  // A far jump (e.g. a search match or a comment an hour into a 2-hour
  // video) can cross many never-measured rows, whose real height is only an
  // estimate (`estimateRowSize`) until they're actually mounted — a single
  // `scrollIntoView` from the pre-jump scroll position would drift against
  // that estimate. `virtualizer.scrollToIndex` does the coarse jump against
  // the virtualizer's own measured/estimated offsets (and self-corrects as
  // rows it crosses get measured), so it's authoritative for distance;
  // `scrollIntoView` only does the final, smooth, exact-center correction
  // once the target is actually mounted nearby. Read through a ref (same
  // pattern as `commitEditRef` above) so the effects below can call it
  // without taking on its own dependencies (`tokenRowIndex`/`virtualizer`)
  // as effect dependencies, which would re-fire them on every unrelated
  // re-render instead of only when the token they're tracking changes.
  const scrollToTokenRef = useRef((_tokenId: string) => {})
  scrollToTokenRef.current = (tokenId) => {
    const rowIndex = tokenRowIndex.get(tokenId)
    if (rowIndex !== undefined) virtualizer.scrollToIndex(rowIndex, { align: 'center' })
    const el = scrollContainerRef.current?.querySelector<HTMLElement>(
      `[data-token-id="${tokenId}"]`,
    )
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  useEffect(() => {
    if (!currentMatch) return
    scrollToTokenRef.current(currentMatch.id)
  }, [currentMatch])

  useEffect(() => {
    if (autoFollow && activeTokenId) scrollToTokenRef.current(activeTokenId)
  }, [activeTokenId, autoFollow])

  // Jumps to a comment's anchored range when it's located from the comments
  // panel (`useSelectionStore`'s `reveal`) — distinct from the selection
  // range itself (which Cmd/Ctrl+A also writes) so this doesn't misfire.
  useEffect(() => {
    if (!revealRequest || !transcript || revealRequest.transcriptId !== transcript.id) return
    scrollToTokenRef.current(revealRequest.tokenId)
  }, [revealRequest, transcript])

  // Floats the selection toolbar above the selected token range (matching
  // the document editor's BubbleMenu), portaled to `document.body` and
  // positioned with `position: fixed` in viewport coordinates — not as an
  // absolutely positioned child of the scrollable transcript panel, which
  // clipped the popup any time it would render partly outside that panel's
  // own box. Recomputed on every selection change, on scroll, and on
  // resize; when there isn't room on either side of the selection it clamps
  // to the top of the viewport instead of disappearing off-screen. Both
  // selection endpoints are always pinned (mounted) above, so this never has
  // to wait on a scroll/mount before it can measure them.
  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    if (!container || selectedTokens.length === 0) {
      setPopupAnchor(null)
      return
    }

    function recompute() {
      if (!container) return
      const firstEl = container.querySelector<HTMLElement>(
        `[data-token-id="${selectedTokens[0].id}"]`,
      )
      const lastEl = container.querySelector<HTMLElement>(
        `[data-token-id="${selectedTokens[selectedTokens.length - 1].id}"]`,
      )
      if (!firstEl || !lastEl) {
        setPopupAnchor(null)
        return
      }
      const firstRect = firstEl.getBoundingClientRect()
      const lastRect = lastEl.getBoundingClientRect()
      const top = Math.min(firstRect.top, lastRect.top)
      const bottom = Math.max(firstRect.bottom, lastRect.bottom)
      const anchorX = (firstRect.left + lastRect.right) / 2

      const GAP = 8
      // Rough estimate — only used to decide above/below placement, not the
      // popup's actual rendered size (that's measured separately below).
      const ESTIMATED_HEIGHT = 48

      if (top - ESTIMATED_HEIGHT - GAP >= POPUP_EDGE) {
        setPopupAnchor({ top: top - GAP, anchorX, placement: 'above' })
      } else if (bottom + ESTIMATED_HEIGHT + GAP <= window.innerHeight - POPUP_EDGE) {
        setPopupAnchor({ top: bottom + GAP, anchorX, placement: 'below' })
      } else {
        // No room above or below (a huge selection filling the viewport) —
        // pin to the top of the viewport rather than hiding.
        setPopupAnchor({ top: POPUP_EDGE, anchorX, placement: 'top' })
      }
    }

    recompute()
    container.addEventListener('scroll', recompute, { passive: true })
    window.addEventListener('resize', recompute)
    return () => {
      container.removeEventListener('scroll', recompute)
      window.removeEventListener('resize', recompute)
    }
  }, [selectedTokens, mergeDraft, commentDraft])

  // Measures the popup's real width once it (re)renders — a long selection
  // summary or the draft mode's input can render wider than the `popupWidth`
  // guess above, which used to push the popup's clamped-by-estimate position
  // partly off the left edge of the viewport. Runs as its own layout effect
  // (after the DOM reflects the current anchor/mode) so the corrected width
  // is applied before the browser paints, not as a visible post-paint jump.
  useLayoutEffect(() => {
    if (!popupAnchor) return
    const width = popupRef.current?.getBoundingClientRect().width
    if (width) setPopupWidth(width)
  }, [popupAnchor, mergeDraft, commentDraft, speakerPickOpen])

  const popupPos = popupAnchor
    ? {
        top: popupAnchor.top,
        left: Math.min(
          Math.max(popupAnchor.anchorX, POPUP_EDGE + popupWidth / 2),
          window.innerWidth - POPUP_EDGE - popupWidth / 2,
        ),
        placement: popupAnchor.placement,
      }
    : null

  function stepMatch(direction: 1 | -1) {
    if (searchMatches.length === 0) return
    setMatchIndex((i) => (i + direction + searchMatches.length) % searchMatches.length)
  }

  function closeSearch() {
    setSearchOpen(false)
    setSearchQuery('')
  }

  // Tracks the drag gesture: a plain click (no movement onto another token)
  // edits/seeks; movement onto a second token starts a range selection
  // instead.
  const dragAnchorRef = useRef<Token | null>(null)
  const draggingRef = useRef(false)

  // A plain click's edit/seek action is deferred ~250ms so a following
  // double-click (play-from-here) can cancel it first — without this, the
  // double-click's own first click would already have opened an edit box or
  // seeked before the "dblclick" event even fires. Any new mousedown or a
  // dblclick clears whatever's pending, so at most one deferred action is
  // ever in flight.
  const SINGLE_CLICK_DELAY_MS = 250
  const pendingClickTimerRef = useRef<number | null>(null)
  function clearPendingClick() {
    if (pendingClickTimerRef.current !== null) {
      window.clearTimeout(pendingClickTimerRef.current)
      pendingClickTimerRef.current = null
    }
  }

  useEffect(() => {
    function handleMouseUp() {
      if (draggingRef.current) {
        finishSelection()
      } else if (dragAnchorRef.current) {
        const token = dragAnchorRef.current
        clearPendingClick()
        pendingClickTimerRef.current = window.setTimeout(() => {
          pendingClickTimerRef.current = null
          if (canEdit) beginEdit(token)
          else onSeekToken(token.start_time)
          clearSelection()
          selectComment(commentIdByTokenId.get(token.id) ?? null)
        }, SINGLE_CLICK_DELAY_MS)
      }
      dragAnchorRef.current = null
      draggingRef.current = false
    }
    document.addEventListener('mouseup', handleMouseUp)
    return () => document.removeEventListener('mouseup', handleMouseUp)
  }, [canEdit, onSeekToken, finishSelection, clearSelection, selectComment, commentIdByTokenId])

  function commitEdit() {
    if (!editingTokenId) return
    const tokenId = editingTokenId
    const token = flatTokens.find((t) => t.id === tokenId)
    const trimmed = editingText.trim()
    setEditingTokenId(null)
    if (!token) return
    if (trimmed === '') {
      deleteTokens.mutate({ tokenIds: [tokenId] })
    } else if (/\s/.test(trimmed)) {
      splitToken.mutate({
        tokenId,
        texts: trimmed.split(/\s+/).filter(Boolean),
      })
    } else {
      editToken.mutate({ tokenId, text: trimmed })
    }
  }

  // Ctrl/Cmd+S commits an in-progress edit and always prevents the browser's
  // "Save page" dialog, since edits are meant to be saved this way. Backspace/
  // Delete deletes the current token selection — the same "clear it to
  // delete it" rule as the Edit draft's empty-confirm, just without having
  // to open the draft first. Both are read through refs so the listener is
  // registered once and isn't re-subscribed on every keystroke/playback tick.
  const commitEditRef = useRef(commitEdit)
  commitEditRef.current = commitEdit

  // Stable wrapper so `TranscriptRow`'s memoization isn't defeated by a
  // fresh `onCommitEdit` identity on every render — only the (at most one)
  // row currently being edited actually uses it, but every mounted row
  // receives the same prop, so its identity must not change on unrelated
  // re-renders (playback ticks, drag steps).
  const onCommitEdit = useCallback(() => commitEditRef.current(), [])
  const onCancelEdit = useCallback(() => setEditingTokenId(null), [])

  const backspaceDeleteRef = useRef<() => boolean>(() => false)
  backspaceDeleteRef.current = () => {
    if (
      !canEdit ||
      editingTokenId !== null ||
      mergeDraft !== null ||
      commentDraft !== null ||
      speakerPickOpen
    ) {
      return false
    }
    if (selectedTokens.length === 0) return false
    deleteSelection()
    return true
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        commitEditRef.current()
        return
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        const target = e.target
        // Let normal text editing happen inside any focused input/textarea
        // (search box, comment/edit drafts) or contenteditable — this
        // shortcut is only for a token range selected in the transcript
        // itself.
        if (
          target instanceof HTMLElement &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        ) {
          return
        }
        if (backspaceDeleteRef.current()) {
          e.preventDefault()
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  // Stable identities for the per-token handlers `TranscriptRow` receives —
  // a fresh closure every render would defeat `React.memo` for every mounted
  // row on every render (playback tick, drag step), not just the row whose
  // own props actually changed. The bodies (assigned to each ref below, past
  // the early returns) can still close over whatever's current each render.
  const handleTokenMouseDownRef = useRef<(token: Token) => void>(() => {})
  const handleTokenMouseDown = useCallback(
    (token: Token) => handleTokenMouseDownRef.current(token),
    [],
  )
  const handleTokenMouseEnterRef = useRef<(token: Token) => void>(() => {})
  const handleTokenMouseEnter = useCallback(
    (token: Token) => handleTokenMouseEnterRef.current(token),
    [],
  )
  const handleTokenDoubleClickRef = useRef<(token: Token) => void>(() => {})
  const handleTokenDoubleClick = useCallback(
    (token: Token) => handleTokenDoubleClickRef.current(token),
    [],
  )
  const onReassignSpeakerRef = useRef<(segmentIds: string[], speakerId: string | null) => void>(
    () => {},
  )
  const onReassignSpeaker = useCallback(
    (segmentIds: string[], speakerId: string | null) =>
      onReassignSpeakerRef.current(segmentIds, speakerId),
    [],
  )
  const onRemoveParagraphBreakRef = useRef<(segmentId: string) => void>(() => {})
  const onRemoveParagraphBreak = useCallback(
    (segmentId: string) => onRemoveParagraphBreakRef.current(segmentId),
    [],
  )

  if (isLoading) {
    return <TranscriptSkeleton />
  }

  if (!transcript || transcript.segments.length === 0) {
    return (
      <div className="p-6 text-center text-body text-text-muted">No transcript available yet.</div>
    )
  }

  handleTokenMouseDownRef.current = (token) => {
    dragAnchorRef.current = token
    draggingRef.current = false
    // A new mousedown means a fresh click sequence — cancel whatever the
    // previous click's mouseup deferred, so a real double-click never lets
    // the first click's edit/seek slip through before the second click lands.
    clearPendingClick()
    // Gives the scroll container keyboard focus so a subsequent Cmd/Ctrl+A
    // is scoped to this transcript (see the container's onKeyDown below)
    // instead of the browser's page-wide select-all.
    scrollContainerRef.current?.focus()
  }

  // Double-click seeks and plays from this token, for viewers and editors
  // alike — takes over the single click's deferred edit/seek before it can
  // fire (see the mouseup handler above).
  handleTokenDoubleClickRef.current = (token) => {
    clearPendingClick()
    onPlayFrom(token.start_time)
  }

  // Scopes Cmd/Ctrl+A to this transcript's tokens rather than the whole page
  // — plain spans aren't natively selectable text, so without this the
  // browser falls back to selecting all page content. Only acts once this
  // container has keyboard focus (set on token mousedown above), so it never
  // fires while typing in an unrelated input/textarea elsewhere on the page.
  function handleContainerKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
      if (!transcript || flatTokens.length === 0) return
      e.preventDefault()
      setSelectionRange(transcript.id, flatTokens[0].id, flatTokens[flatTokens.length - 1].id)
    }
  }

  handleTokenMouseEnterRef.current = (token) => {
    if (!dragAnchorRef.current || !transcript) return
    if (!draggingRef.current) {
      if (token.id === dragAnchorRef.current.id) return
      draggingRef.current = true
      startSelection(transcript.id, dragAnchorRef.current.id)
    }
    extendSelection(token.id)
  }

  onReassignSpeakerRef.current = (segmentIds, speakerId) => {
    reassignSegmentSpeaker.mutate({ segmentIds, speakerId })
  }

  onRemoveParagraphBreakRef.current = (segmentId) => {
    removeParagraphBreak.mutate(segmentId)
  }

  function breakParagraph() {
    const first = selectedTokens[0]
    if (!selectionStartSegment || !first) return
    insertParagraphBreak.mutate({
      segmentId: selectionStartSegment.id,
      tokenId: first.id,
      startsSegment: selectionStartSegment.tokens[0]?.id === first.id,
    })
    clearSelection()
  }

  function assignSelectionSpeaker(speakerId: string | null) {
    const first = selectedTokens[0]
    const last = selectedTokens[selectedTokens.length - 1]
    if (!first || !last) return
    reassignRangeSpeaker.mutate({ startTokenId: first.id, endTokenId: last.id, speakerId })
    setSpeakerPickFor(null)
    clearSelection()
  }

  function beginEdit(token: Token) {
    setMergeDraft(null)
    setCommentDraft(null)
    setEditingTokenId(token.id)
    setEditingText(token.text)
  }

  // Clearing the draft to empty deletes the whole selection — mirrors the
  // single-token double-click-to-clear pattern (commitEdit above), so there's
  // one "clear text to delete" rule instead of a separate Delete action.
  // Otherwise the typed text replaces the selection (`POST /tokens/replace`):
  // the server keeps unchanged words and their timing, and the range may span
  // segments. Unchanged text sends nothing.
  function confirmMerge() {
    if (mergeDraft === null) return
    const trimmed = mergeDraft.trim()
    if (trimmed === '') {
      deleteSelection()
      return
    }
    const first = selectedTokens[0]
    const last = selectedTokens[selectedTokens.length - 1]
    if (first && last && trimmed.split(/\s+/).join(' ') !== selectionInfo?.text) {
      replaceRange.mutate({
        startTokenId: first.id,
        endTokenId: last.id,
        tokenIds: selectedTokens.map((t) => t.id),
        text: trimmed,
      })
    }
    setMergeDraft(null)
    clearSelection()
  }

  function confirmComment() {
    if (commentDraft === null || commentDraft.trim() === '' || selectedTokens.length === 0) return
    createComment.mutate({
      startTokenId: selectedTokens[0].id,
      endTokenId: selectedTokens[selectedTokens.length - 1].id,
      text: commentDraft.trim(),
    })
    setCommentDraft(null)
    clearSelection()
  }

  // Writes both a plain-text and a marker-HTML clipboard entry so pasting
  // into a document reconstructs an inline clip reference (not just the
  // excerpt string) while pasting elsewhere still yields plain text — see
  // `clipClipboard.ts`. Anchored to whichever transcript (original or
  // translation) is currently on screen, same as `addSelectionToDocument`.
  function copySelection() {
    if (!transcript || selectedTokens.length === 0 || !selectionInfo) return
    void writeClipToClipboard(
      selectionInfo.text,
      clipBlockMarkerHtml(
        {
          nodeId: crypto.randomUUID(),
          transcriptId: transcript.id,
          videoId,
          startTokenId: selectedTokens[0].id,
          endTokenId: selectedTokens[selectedTokens.length - 1].id,
        },
        selectionInfo.text,
      ),
    )
  }

  // Anchors the clip to whichever transcript (original or translation) is
  // currently on screen — not forced to the original, unlike chat citations
  // (see docs/1100_document_builder.md's anchor-resolution rationale).
  function addSelectionToDocument() {
    if (!transcript || selectedTokens.length === 0) return
    queueInsert({
      transcriptId: transcript.id,
      videoId,
      startTokenId: selectedTokens[0].id,
      endTokenId: selectedTokens[selectedTokens.length - 1].id,
    })
    clearSelection()
  }

  function deleteSelection() {
    deleteTokens.mutate({ tokenIds: selectedTokens.map((t) => t.id) })
    setMergeDraft(null)
    clearSelection()
  }

  const allSelectedHighlighted =
    selectedTokens.length > 0 && selectedTokens.every((t) => t.is_highlighted)

  function toggleHighlightSelection() {
    highlightTokens.mutate({
      tokenIds: selectedTokens.map((t) => t.id),
      isHighlighted: !allSelectedHighlighted,
    })
    clearSelection()
  }

  const toolbarActions: ToolbarAction[] = []
  if (selectionInfo) {
    toolbarActions.push(
      {
        id: 'play',
        icon: PlayIcon,
        label: 'Play selection',
        variant: 'primary',
        onClick: () => onPlaySelection(selectionInfo.startTime, selectionInfo.endTime),
      },
      {
        id: 'copy',
        icon: CopyIcon,
        label: 'Copy',
        onClick: copySelection,
      },
    )
    if (canEdit) {
      toolbarActions.push({
        id: 'highlight',
        icon: HighlighterIcon,
        label: allSelectedHighlighted ? 'Remove highlight' : 'Highlight',
        variant: 'highlighted',
        active: allSelectedHighlighted,
        onClick: toggleHighlightSelection,
      })
      toolbarActions.push({
        id: 'edit',
        icon: EditIcon,
        label: 'Edit',
        onClick: () => setMergeDraft(selectionInfo.text),
      })
      if (canBreakParagraph) {
        toolbarActions.push({
          id: 'new-paragraph',
          icon: ParagraphIcon,
          label: 'New paragraph here',
          onClick: breakParagraph,
        })
      }
      if (speakers && speakers.length > 0) {
        toolbarActions.push({
          id: 'change-speaker',
          icon: SpeakerIcon,
          label: 'Change speaker…',
          onClick: () => setSpeakerPickFor(selectionKey),
        })
      }
      toolbarActions.push({
        id: 'comment',
        icon: CommentIcon,
        label: 'Comment',
        variant: 'highlight',
        onClick: () => setCommentDraft(''),
      })
      toolbarActions.push({
        id: 'add-to-document',
        icon: DocumentIcon,
        label: 'Add to Document',
        onClick: addSelectionToDocument,
      })
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-glass-line px-4 py-2">
        {searchOpen ? (
          <div className="flex flex-1 items-center gap-1">
            <SearchIcon className="h-4 w-4 shrink-0 text-text-muted" />
            <input
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') stepMatch(e.shiftKey ? -1 : 1)
                if (e.key === 'Escape') closeSearch()
              }}
              placeholder="Find in transcript…"
              className="min-w-0 flex-1 rounded-lg border border-glass-line bg-glass px-2 py-1 text-small text-text backdrop-blur-sm"
            />
            <span className="shrink-0 font-mono text-small text-text-muted">
              {searchQuery
                ? `${searchMatches.length > 0 ? matchIndex + 1 : 0}/${searchMatches.length}`
                : ''}
            </span>
            <button
              type="button"
              aria-label="Previous match"
              title="Previous match"
              disabled={searchMatches.length === 0}
              onClick={() => stepMatch(-1)}
              className="rounded-lg p-1 text-text-muted hover:bg-glass disabled:opacity-40"
            >
              <ChevronUpIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="Next match"
              title="Next match"
              disabled={searchMatches.length === 0}
              onClick={() => stepMatch(1)}
              className="rounded-lg p-1 text-text-muted hover:bg-glass disabled:opacity-40"
            >
              <ChevronDownIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="Close search"
              title="Close search"
              onClick={closeSearch}
              className="rounded-lg p-1 text-text-muted hover:bg-glass"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            aria-label="Search transcript"
            title="Search transcript"
            onClick={() => setSearchOpen(true)}
            className="rounded-lg p-1 text-text-muted hover:bg-glass"
          >
            <SearchIcon className="h-4 w-4" />
          </button>
        )}
        <label className="ml-auto flex items-center gap-2 text-small text-text-muted">
          <input
            type="checkbox"
            checked={autoFollow}
            onChange={(e) => setAutoFollow(e.target.checked)}
            className="accent-brand"
          />
          Auto-follow
        </label>
      </div>

      <SpeakerBar videoId={videoId} speakers={speakers ?? []} canEdit={canEdit} />

      {selectionInfo &&
        popupPos &&
        createPortal(
          // Solid, not glass: this floats over arbitrary transcript text, so
          // legibility wins over the frosted look used for the surrounding
          // chrome — same call as the other floating overlay shells
          // (Popover/DropdownMenu/Select/Dialog content).
          <div
            ref={popupRef}
            className="fixed z-50 w-max max-w-[90vw] overflow-hidden rounded-lg border border-border bg-surface shadow-lg"
            style={{
              top: popupPos.top,
              left: popupPos.left,
              transform:
                popupPos.placement === 'above' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
            }}
          >
            {mergeDraft !== null ? (
              <SelectionToolbar
                mode="draft"
                draft={{
                  label: 'Edit to:',
                  value: mergeDraft,
                  onChange: setMergeDraft,
                  onConfirm: confirmMerge,
                  onCancel: () => setMergeDraft(null),
                }}
              />
            ) : speakerPickOpen ? (
              <div
                role="group"
                aria-label="Choose speaker"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setSpeakerPickFor(null)
                }}
                className="flex flex-wrap items-center gap-2 border-b border-brand-subtle bg-brand-subtle px-4 py-2 text-small text-text-muted"
              >
                <span>Speaker:</span>
                {(speakers ?? []).map((speaker) => (
                  <button
                    key={speaker.id}
                    type="button"
                    onClick={() => assignSelectionSpeaker(speaker.id)}
                    className="rounded-lg border border-border bg-surface px-2 py-1 text-text hover:bg-surface-raised"
                  >
                    {speakerLabel(speaker)}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => assignSelectionSpeaker(null)}
                  className="rounded-lg border border-border bg-surface px-2 py-1 text-text hover:bg-surface-raised"
                >
                  Unknown speaker
                </button>
                <button
                  type="button"
                  onClick={() => setSpeakerPickFor(null)}
                  className="rounded-lg px-2 py-1 text-text-muted hover:bg-surface-raised"
                >
                  Cancel
                </button>
              </div>
            ) : commentDraft !== null ? (
              <SelectionToolbar
                mode="draft"
                draft={{
                  label: 'Comment:',
                  value: commentDraft,
                  onChange: setCommentDraft,
                  onConfirm: confirmComment,
                  onCancel: () => setCommentDraft(null),
                  accentClass: 'border-warning-subtle bg-warning-subtle',
                  inputAccentClass: 'border-warning',
                }}
              />
            ) : (
              <SelectionToolbar
                mode="actions"
                summary={{
                  text: selectionInfo.text,
                  timecode: `${formatTime(selectionInfo.startTime)} – ${formatTime(selectionInfo.endTime)}`,
                }}
                actions={toolbarActions}
                onClear={() => clearSelection()}
              />
            )}
          </div>,
          document.body,
        )}

      <div
        ref={scrollContainerRef}
        tabIndex={0}
        onKeyDown={handleContainerKeyDown}
        className="flex-1 overflow-y-auto px-4 select-none focus:outline-none"
      >
        <div style={{ height: virtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = rows[virtualRow.index]
            const selectionClip =
              row.kind === 'chunk' && selectionIndexRange
                ? {
                    start: Math.max(selectionIndexRange.lo, row.startIndex),
                    end: Math.min(selectionIndexRange.hi, row.endIndex),
                  }
                : null
            const hasSelection = selectionClip !== null && selectionClip.start <= selectionClip.end
            const isEditingRow = virtualRow.index === editingTokenRowIndex

            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                <TranscriptRow
                  row={row}
                  canEdit={canEdit}
                  speakers={speakers}
                  speakerNames={speakerNames}
                  onReassignSpeaker={onReassignSpeaker}
                  onRemoveParagraphBreak={onRemoveParagraphBreak}
                  selectedStart={hasSelection ? (selectionClip?.start ?? null) : null}
                  selectedEnd={hasSelection ? (selectionClip?.end ?? null) : null}
                  activeTokenId={virtualRow.index === activeRowIndex ? activeTokenId : null}
                  currentMatchId={
                    virtualRow.index === currentMatchRowIndex ? (currentMatch?.id ?? null) : null
                  }
                  matchIds={matchIds}
                  commentedTokenInfo={commentedTokenInfo}
                  editingTokenId={isEditingRow ? editingTokenId : null}
                  editingText={isEditingRow ? editingText : ''}
                  onEditingTextChange={setEditingText}
                  onCommitEdit={onCommitEdit}
                  onCancelEdit={onCancelEdit}
                  onTokenMouseDown={handleTokenMouseDown}
                  onTokenMouseEnter={handleTokenMouseEnter}
                  onTokenDoubleClick={handleTokenDoubleClick}
                />
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/** Placeholder lines shaped like the transcript (speaker header, timecode,
 * wrapped text) that pulse while it loads. */
function TranscriptSkeleton() {
  const paragraphs = [
    [100, 96, 92, 60],
    [100, 88, 97, 74],
    [94, 100, 45],
  ]
  return (
    <div role="status" aria-label="Loading transcript" className="animate-pulse space-y-5 p-4">
      <span className="sr-only">Loading transcript…</span>
      <div className="h-3 w-28 rounded bg-glass-line" />
      {paragraphs.map((lines, p) => (
        <div key={p} className="space-y-2.5">
          <div className="h-2.5 w-10 rounded bg-glass-line" />
          {lines.map((width, i) => (
            <div key={i} className="h-3.5 rounded bg-glass-line" style={{ width: `${width}%` }} />
          ))}
        </div>
      ))}
    </div>
  )
}
