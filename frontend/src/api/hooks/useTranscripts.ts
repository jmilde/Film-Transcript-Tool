import { useQuery } from '@tanstack/react-query'
import { api, unwrap } from '../client'
import type { components } from '../schema'

export type TranscriptSummary = components['schemas']['TranscriptSummary']
export type Transcript = components['schemas']['TranscriptRead']
export type Segment = components['schemas']['SegmentRead']
export type Token = components['schemas']['TokenRead']

/** All transcripts (original + translations) available for a video. */
export function useTranscripts(videoId: string) {
  return useQuery({
    queryKey: ['transcripts', videoId],
    queryFn: async () =>
      unwrap(
        await api.GET('/videos/{video_id}/transcripts', {
          params: { path: { video_id: videoId } },
        }),
      ),
  })
}

/** Full transcript detail: segments + tokens. */
export function useTranscript(transcriptId: string | null) {
  return useQuery({
    queryKey: ['transcript', transcriptId],
    enabled: transcriptId !== null,
    queryFn: async () =>
      unwrap(
        await api.GET('/transcripts/{transcript_id}', {
          params: { path: { transcript_id: transcriptId as string } },
        }),
      ),
  })
}

export async function splitSegment(segmentId: string, tokenId: string, startsParagraph = false) {
  return unwrap(
    await api.POST('/segments/{segment_id}/split', {
      params: { path: { segment_id: segmentId } },
      body: { token_id: tokenId, starts_paragraph: startsParagraph },
    }),
  )
}

export async function setParagraphBreak(segmentId: string, startsParagraph: boolean) {
  return unwrap(
    await api.PATCH('/segments/{segment_id}', {
      params: { path: { segment_id: segmentId } },
      body: { starts_paragraph: startsParagraph },
    }),
  )
}

/** PATCH a segment's speaker (and optionally its paragraph flag). */
export async function updateSegment(
  segmentId: string,
  body: { speaker_id?: string | null; starts_paragraph?: boolean },
) {
  return unwrap(
    await api.PATCH('/segments/{segment_id}', {
      params: { path: { segment_id: segmentId } },
      body,
    }),
  )
}

/** Just the structure `reassignRangeSpeaker` needs: segments in order with
 * their visible token ids. A `Transcript` fits, and so does what the
 * transcript editor derives from its own document. */
export interface SegmentLayout {
  segments: { id: string; tokens: { id: string }[] }[]
}

/** A segment split made by `reassignRangeSpeaker`: `atTokenId` now starts
 * segment `to`, split off `from`. */
export interface SegmentSplit {
  atTokenId: string
  from: string
  to: string
}

/**
 * Credit a token range to `speakerId`, even part-way through segments: split
 * off the range's edges where they fall inside a segment, then reassign every
 * segment the range now covers. Sequential requests (each split depends on the
 * previous one's result) — not atomic, but every step leaves a valid
 * transcript. `layout` must be current. Returns the splits made. Takes the
 * segment calls so a caller can wrap them (e.g. to patch a cache).
 */
export async function reassignRangeSpeaker(
  layout: SegmentLayout,
  input: { startTokenId: string; endTokenId: string; speakerId: string | null },
  segmentApi: { split: typeof splitSegment; update: typeof updateSegment } = {
    split: splitSegment,
    update: updateSegment,
  },
): Promise<SegmentSplit[]> {
  const segments = layout.segments
  const splits: SegmentSplit[] = []
  const indexOf = (tokenId: string) =>
    segments.findIndex((s) => s.tokens.some((t) => t.id === tokenId))
  const si = indexOf(input.startTokenId)
  const ei = indexOf(input.endTokenId)
  if (si === -1 || ei === -1) return splits

  let startSegmentId = segments[si].id
  if (segments[si].tokens[0].id !== input.startTokenId) {
    const [, tail] = await segmentApi.split(startSegmentId, input.startTokenId)
    splits.push({ atTokenId: input.startTokenId, from: startSegmentId, to: tail.id })
    startSegmentId = tail.id
  }
  // When the range sits in one segment, its end now lives in the tail.
  const endSegmentId = si === ei ? startSegmentId : segments[ei].id
  const endTokens = segments[ei].tokens
  const endAt = endTokens.findIndex((t) => t.id === input.endTokenId)
  if (endAt < endTokens.length - 1) {
    const after = endTokens[endAt + 1].id
    const [, tail] = await segmentApi.split(endSegmentId, after)
    splits.push({ atTokenId: after, from: endSegmentId, to: tail.id })
  }

  const covered = [
    startSegmentId,
    ...segments.slice(si + 1, ei).map((s) => s.id),
    ...(ei > si ? [endSegmentId] : []),
  ]
  for (const segmentId of covered) {
    await segmentApi.update(segmentId, { speaker_id: input.speakerId })
  }
  return splits
}
