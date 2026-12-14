import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import type { Speaker } from '../api/hooks/useSpeakers'
import type { Token } from '../api/hooks/useTranscripts'
import { usePlaybackStore } from '../store/playback'
import { TranscriptViewer } from '../features/transcript/TranscriptViewer'
import { TranscriptEditor } from '../features/transcriptEditor/TranscriptEditor'
import type { ReplaceRangeInput, SegmentApi } from '../features/transcriptEditor/TranscriptEditor'
import { makeSyntheticTranscript } from '../features/transcriptEditor/syntheticTranscript'

const SPEAKERS: Speaker[] = [0, 1, 2].map((i) => ({
  id: `spk-${i}`,
  video_id: 'synthetic',
  provider_identifier: `speaker_${i}`,
  name: null,
  color: null,
}))

let mockId = 0
/** Stand-in for `POST /tokens/replace`: one new token per word after a short
 * delay, so the save loop runs without a backend. */
async function mockReplace(input: ReplaceRangeInput): Promise<Token[]> {
  await new Promise((r) => setTimeout(r, 150))
  return input.text
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      mockId += 1
      return {
        id: `mock-${mockId}`,
        segment_id: 'seg-0',
        original_text: word,
        edited_text: null,
        text: word,
        start_time: 0,
        end_time: 0.3,
        is_highlighted: false,
      }
    })
}

/** Stand-ins for the segment endpoints, same delay as `mockReplace`. */
const MOCK_SEGMENT_API: SegmentApi = {
  split: async (segmentId) => {
    await new Promise((r) => setTimeout(r, 150))
    mockId += 1
    return [
      { id: segmentId, speaker_id: null, starts_paragraph: false },
      { id: `mock-seg-${mockId}`, speaker_id: null, starts_paragraph: true },
    ]
  },
  setParagraphBreak: async (segmentId, startsParagraph) => {
    await new Promise((r) => setTimeout(r, 150))
    return { id: segmentId, speaker_id: null, starts_paragraph: startsParagraph }
  },
  update: async (segmentId) => {
    await new Promise((r) => setTimeout(r, 150))
    return { id: segmentId, speaker_id: null, starts_paragraph: false }
  },
}

/**
 * DEV-ONLY performance trial for the transcript editor spike:
 * `/dev/editor-spike?tokens=10000` renders the editor on a synthetic
 * transcript, `&viewer=1` the current read-only viewer on the same data as a
 * baseline, `&play=1` advances simulated playback at 4Hz.
 */
export function EditorSpike() {
  const [params] = useSearchParams()
  const tokens = Number(params.get('tokens') ?? 10000)
  const useViewer = params.get('viewer') === '1'
  const play = params.get('play') === '1'
  const transcript = useMemo(() => makeSyntheticTranscript(tokens), [tokens])
  const currentTime = usePlaybackStore((s) => s.currentTime)
  const setCurrentTime = usePlaybackStore((s) => s.setCurrentTime)
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!play) return
    const id = setInterval(() => {
      setCurrentTime(usePlaybackStore.getState().currentTime + 0.25)
      setTick((t) => t + 1)
    }, 250)
    return () => clearInterval(id)
  }, [play, setCurrentTime])

  return (
    <div className="h-screen bg-surface p-4 text-text">
      <div className="mx-auto h-full max-w-3xl rounded-lg border border-border">
        {useViewer ? (
          <TranscriptViewer
            transcript={transcript}
            speakers={SPEAKERS}
            isLoading={false}
            onSeekToken={setCurrentTime}
            onPlaySelection={() => {}}
            onPlayFrom={setCurrentTime}
            canEdit
            videoId="synthetic"
          />
        ) : (
          <TranscriptEditor
            transcript={transcript}
            speakers={SPEAKERS}
            canEdit
            currentTime={currentTime}
            videoId="synthetic"
            onSeekToken={setCurrentTime}
            onPlayFrom={setCurrentTime}
            onPlaySelection={setCurrentTime}
            replaceRange={mockReplace}
            segmentApi={MOCK_SEGMENT_API}
            reloadTranscript={async () => transcript}
          />
        )}
      </div>
    </div>
  )
}
