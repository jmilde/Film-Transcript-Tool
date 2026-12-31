import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentProps } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { useVideo } from '../api/hooks/useVideos'
import { useProject } from '../api/hooks/useProjects'
import { proxyUrl, useMediaToken, useWaveform } from '../api/hooks/useMedia'
import { useCreateSpeaker, useSpeakers } from '../api/hooks/useSpeakers'
import { useTranscript, useTranscripts } from '../api/hooks/useTranscripts'
import { transcriptAnchor, useComments } from '../api/hooks/useComments'
import { usePlaybackStore } from '../store/playback'
import { useSelectionStore } from '../store/selection'
import { useDocumentPanelStore } from '../store/documentPanel'
import { useSearchOverlayStore } from '../store/searchOverlay'
import { VideoPlayer } from '../features/player/VideoPlayer'
import { Waveform } from '../features/player/Waveform'
import { TranscriptPlaceholder } from '../features/transcript/TranscriptPlaceholder'
import { TranscriptEditor } from '../features/transcriptEditor/TranscriptEditor'
import { useTranscriptWrites } from '../features/transcriptEditor/useTranscriptWrites'
import type { TranscriptWrites } from '../features/transcriptEditor/useTranscriptWrites'
import { CommentsPanel } from '../features/comments/CommentsPanel'
import { TranslationControl } from '../features/translation/TranslationControl'
import { ExportControl } from '../features/export/ExportControl'
import { ReturnToOrigin } from '../features/navigation/ReturnToOrigin'
import { Card } from '../components/ui/Card'
import { X as CloseIcon } from 'lucide-react'
import type { PendingSearchNav } from '../features/search/types'
import type { Transcript } from '../api/hooks/useTranscripts'
import type { Comment } from '../api/hooks/useComments'

export function VideoWorkspace() {
  const { videoId } = useParams<{ videoId: string }>()
  if (!videoId) return null
  return <VideoWorkspaceInner key={videoId} videoId={videoId} />
}

function VideoWorkspaceInner({ videoId }: { videoId: string }) {
  const { data: video, isError: videoError } = useVideo(videoId)
  const { data: project } = useProject(video?.project_id)
  // Viewers can watch/read but not edit; default to false until the
  // project's role is known so edit controls don't flash on then off.
  const canEdit = project ? project.my_role !== 'viewer' : false
  const { data: media } = useMediaToken(videoId)
  const waveform = useWaveform(videoId)
  const { data: transcripts, isLoading: transcriptsLoading } = useTranscripts(videoId)
  const { data: speakers } = useSpeakers(videoId)
  const createSpeaker = useCreateSpeaker(videoId)
  const videoRef = useRef<HTMLVideoElement>(null)
  const resetPlayback = usePlaybackStore((s) => s.reset)
  // Deliberately no `currentTime` subscription here: it changes several
  // times a second during playback, and re-rendering this whole page each
  // time costs battery. The pieces that show the playhead (player,
  // waveform, the transcript editors via `PlayheadTranscriptEditor`)
  // subscribe themselves.
  const setSelectionRange = useSelectionStore((s) => s.setRange)
  const navigate = useNavigate()
  const openSearchOverlay = useSearchOverlayStore((s) => s.open)

  // Set via navigate(..., { state }) when arriving from a search hit or a
  // chat citation. Applied once below, after the transcript/comments it
  // targets have loaded.
  const location = useLocation()
  const pendingSearch = location.state as PendingSearchNav | null
  const appliedSearchRef = useRef(false)

  // Reset playback state when switching videos.
  useEffect(() => resetPlayback, [videoId, resetPlayback])

  const setActiveProject = useDocumentPanelStore((s) => s.setActiveProject)
  useEffect(() => {
    if (project) setActiveProject(project.id)
  }, [project, setActiveProject])

  // Pauses playback once it reaches the end of a "play selection" request.
  const selectionEndRef = useRef<number | null>(null)
  useEffect(
    () =>
      usePlaybackStore.subscribe((state) => {
        if (selectionEndRef.current !== null && state.currentTime >= selectionEndRef.current) {
          videoRef.current?.pause()
          selectionEndRef.current = null
        }
      }),
    [],
  )

  // The left pane always shows the original transcript.
  const transcriptId = useMemo(() => {
    if (!transcripts || transcripts.length === 0) return null
    return (transcripts.find((t) => t.type === 'original') ?? transcripts[0]).id
  }, [transcripts])
  const {
    data: transcript,
    isLoading: transcriptDetailLoading,
    refetch: refetchTranscript,
  } = useTranscript(transcriptId)
  // Covers both fetches: until the video's transcript list arrives there is
  // no `transcriptId` yet, and the detail query is disabled (not loading) —
  // without the list check, that window showed "No transcript available yet."
  const transcriptLoading = transcriptsLoading || (transcriptId !== null && transcriptDetailLoading)
  const { data: comments, isLoading: commentsLoading } = useComments(transcriptId)

  const queryClient = useQueryClient()

  // Optional right pane: a translation, chosen via TranslationControl (docs
  // §11 dual transcript view). Cleared if the video changes underneath it.
  const [secondTranscriptId, setSecondTranscriptId] = useState<string | null>(null)
  const {
    data: secondTranscript,
    isLoading: secondTranscriptLoading,
    refetch: refetchSecondTranscript,
  } = useTranscript(secondTranscriptId)
  const { data: secondComments } = useComments(secondTranscriptId)
  // Editor writes that keep each transcript's cached copy current.
  const writes = useTranscriptWrites(transcriptId)
  const secondWrites = useTranscriptWrites(secondTranscriptId)

  function seek(seconds: number) {
    if (videoRef.current) videoRef.current.currentTime = seconds
  }

  function playSelection(startTime: number, endTime: number) {
    if (!videoRef.current) return
    videoRef.current.currentTime = startTime
    selectionEndRef.current = endTime
    void videoRef.current.play()
  }

  // Seeks and plays with no stop time — a double-clicked transcript token's
  // action, distinct from `playSelection`'s bounded range.
  function playFrom(seconds: number) {
    if (!videoRef.current) return
    videoRef.current.currentTime = seconds
    selectionEndRef.current = null
    void videoRef.current.play()
  }

  // Lets the document panel reuse this page's own player for a clip from
  // this video, instead of spawning a second one (see store/playback.ts).
  // `playSelection` only closes over refs, so capturing it once per video
  // (rather than re-setting every render) is safe — it always reads the
  // current ref values regardless of which render's closure gets stored.
  const setActiveVideo = usePlaybackStore((s) => s.setActiveVideo)
  useEffect(() => {
    setActiveVideo(videoId, playSelection)
    return () => setActiveVideo(null, null)
  }, [videoId, setActiveVideo])

  // Applies a pending search-result navigation: seek to it and highlight its
  // range. Transcript-kind results carry their own token id/time directly;
  // comment-kind results only carry the comment id, so its anchor range is
  // looked up from the loaded comments once they arrive. Speaker-kind results
  // have no timecode or range — arriving at the video is enough.
  useEffect(() => {
    if (!pendingSearch || appliedSearchRef.current) return
    if (
      pendingSearch.kind === 'transcript' &&
      pendingSearch.transcriptId &&
      pendingSearch.startTime !== null
    ) {
      appliedSearchRef.current = true
      seek(pendingSearch.startTime)
      setSelectionRange(
        pendingSearch.transcriptId,
        pendingSearch.id,
        pendingSearch.endTokenId ?? pendingSearch.id,
      )
    } else if (pendingSearch.kind === 'comment' && comments) {
      const comment = comments.find((c) => c.id === pendingSearch.id)
      const anchor = comment && transcriptAnchor(comment)
      if (anchor) {
        appliedSearchRef.current = true
        seek(anchor.in_time)
        setSelectionRange(anchor.transcript_id, anchor.start_token_id, anchor.end_token_id)
      }
    } else if (pendingSearch.kind === 'speaker') {
      appliedSearchRef.current = true
    }
  }, [pendingSearch, comments, setSelectionRange])

  // Transcripts — the original and a side-by-side translation alike — are
  // edited in place (free typing over the structured model); before there's
  // a transcript, a placeholder shows loading or the empty state. Each transcript is independent:
  // editing a translation never touches the original.
  function transcriptPane(pane: {
    transcript: Transcript | undefined
    comments: Comment[] | undefined
    isLoading: boolean
    refetch: (options: { throwOnError: boolean }) => Promise<{ data?: Transcript }>
    writes: TranscriptWrites
  }) {
    const t = pane.transcript
    return t && t.segments.length > 0 ? (
      <PlayheadTranscriptEditor
        key={t.id}
        transcript={t}
        speakers={speakers}
        comments={pane.comments}
        canEdit={canEdit}
        videoId={videoId}
        onSeekToken={seek}
        onPlayFrom={playFrom}
        onPlaySelection={playSelection}
        replaceRange={pane.writes.replaceRange}
        segmentApi={pane.writes.segmentApi}
        setHighlight={pane.writes.setHighlight}
        setTiming={pane.writes.setTiming}
        getPlayhead={() => videoRef.current?.currentTime ?? usePlaybackStore.getState().currentTime}
        createSpeaker={createSpeaker.mutateAsync}
        reloadTranscript={async () => (await pane.refetch({ throwOnError: true })).data}
        onSaved={() => void queryClient.invalidateQueries({ queryKey: ['comments', t.id] })}
      />
    ) : (
      <TranscriptPlaceholder isLoading={pane.isLoading} />
    )
  }
  const originalTranscriptPane = transcriptPane({
    transcript,
    comments,
    isLoading: transcriptLoading,
    refetch: refetchTranscript,
    writes,
  })

  const src = media ? proxyUrl(videoId, media.token) : undefined

  if (videoError) {
    return <p className="text-danger-text">Could not load this video.</p>
  }

  return (
    <div className="flex h-full flex-col">
      <div className="mb-3 flex items-center gap-3">
        {pendingSearch &&
          (pendingSearch.origin === 'chat' ? (
            <ReturnToOrigin
              label="Back to chat"
              onClick={() => void navigate(pendingSearch.returnTo)}
            />
          ) : (
            <ReturnToOrigin label="Back to search" onClick={() => openSearchOverlay()} />
          ))}
        <h2 className="truncate text-h3 text-text">{video?.name ?? 'Video'}</h2>
        <div className="ml-auto flex items-center gap-2">
          <TranslationControl
            videoId={videoId}
            originalTranscriptId={transcriptId}
            transcripts={transcripts}
            secondTranscriptId={secondTranscriptId}
            onSelectSecond={setSecondTranscriptId}
          />
          <ExportControl
            videoName={video?.name}
            transcripts={transcripts}
            defaultTranscriptId={transcriptId}
          />
        </div>
      </div>

      {/* Numeric sizes are pixels in v4; strings without units are percentages.
          Dense workspace stays neutral (no tint) per frontend/CLAUDE.md — the
          glass-strong fill just lets the app shell's blob background show
          through, blurred, the same way every other frosted panel does. */}
      <Group
        orientation="horizontal"
        className="flex-1 overflow-hidden rounded-xl border border-glass-line"
      >
        <Panel defaultSize="55" minSize="30" className="bg-glass-strong backdrop-blur-md">
          {secondTranscriptId ? (
            <Group orientation="horizontal" className="h-full">
              <Panel defaultSize="50" minSize="20" className="flex h-full flex-col">
                <div className="border-b border-glass-line px-4 py-1.5 font-display text-[11px] font-semibold tracking-wide text-text-muted uppercase">
                  Original
                </div>
                <div className="min-h-0 flex-1">{originalTranscriptPane}</div>
              </Panel>
              <Separator className="w-1.5 bg-glass-line transition-colors hover:bg-brand-subtle" />
              <Panel defaultSize="50" minSize="20" className="flex h-full flex-col">
                <div className="flex items-center justify-between border-b border-glass-line px-4 py-1.5 font-display text-[11px] font-semibold tracking-wide text-text-muted uppercase">
                  Translation ({secondTranscript?.language ?? '…'})
                  <button
                    type="button"
                    aria-label="Close translation"
                    title="Close translation"
                    onClick={() => setSecondTranscriptId(null)}
                    className="rounded-md p-0.5 normal-case text-text-muted hover:bg-glass hover:text-text"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="min-h-0 flex-1">
                  {transcriptPane({
                    transcript: secondTranscript,
                    comments: secondComments,
                    isLoading: secondTranscriptLoading,
                    refetch: refetchSecondTranscript,
                    writes: secondWrites,
                  })}
                </div>
              </Panel>
            </Group>
          ) : (
            originalTranscriptPane
          )}
        </Panel>
        <Separator className="w-1.5 bg-glass-line transition-colors hover:bg-brand-subtle" />
        <Panel defaultSize="45" minSize="25">
          {/* Player and comments are their own floating glass cards (not one
              solid panel fill) so the blob background shows between them,
              matching the mockup's separate player-card/comments-card look —
              and avoiding a glass-on-glass double blur. */}
          <div className="h-full space-y-3 overflow-y-auto p-4">
            <Card variant="dense" className="space-y-2 !p-0">
              {src ? (
                <VideoPlayer src={src} videoRef={videoRef} />
              ) : (
                <div className="flex aspect-video items-center justify-center rounded-t-xl bg-surface-raised text-body text-text-muted">
                  Loading player…
                </div>
              )}
              {waveform.data && (
                <div className="px-3 pb-3">
                  <Waveform peaks={waveform.data.peaks} onSeek={seek} />
                </div>
              )}
            </Card>
            <Card variant="dense">
              <CommentsPanel
                transcriptId={transcriptId}
                comments={comments}
                isLoading={transcriptId !== null && commentsLoading}
                onLocate={seek}
              />
            </Card>
          </div>
        </Panel>
      </Group>
    </div>
  )
}

/** The transcript editor, re-rendered with the playhead on its own so the
 * page around it isn't. */
function PlayheadTranscriptEditor(
  props: Omit<ComponentProps<typeof TranscriptEditor>, 'currentTime'>,
) {
  const currentTime = usePlaybackStore((s) => s.currentTime)
  return <TranscriptEditor {...props} currentTime={currentTime} />
}
