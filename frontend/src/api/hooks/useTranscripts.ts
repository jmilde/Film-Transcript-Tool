import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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

/** Reassign which speaker is credited for one or more segments
 * (`PATCH /segments/{id}`) — distinct from renaming a speaker
 * (`useUpdateSpeaker`), which changes that speaker's name everywhere they're
 * credited instead. Accepts several segment ids since the transcript view
 * groups consecutive same-speaker segments under one header; reassigning
 * that header's speaker reassigns every segment it visually spans. */
export function useReassignSegmentSpeaker(transcriptId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (input: { segmentIds: string[]; speakerId: string | null }) =>
      Promise.all(
        input.segmentIds.map(async (segmentId) =>
          unwrap(
            await api.PATCH('/segments/{segment_id}', {
              params: { path: { segment_id: segmentId } },
              body: { speaker_id: input.speakerId },
            }),
          ),
        ),
      ),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['transcript', transcriptId] }),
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

/**
 * Insert a paragraph break before `tokenId` (docs/500 §4): flags its segment
 * when the token already starts one, otherwise splits the segment there with
 * the new half flagged. Token ids are unchanged either way, so comments and
 * clips anchored to them are unaffected.
 */
export function useInsertParagraphBreak(transcriptId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (input: { segmentId: string; tokenId: string; startsSegment: boolean }) => {
      if (input.startsSegment) await setParagraphBreak(input.segmentId, true)
      else await splitSegment(input.segmentId, input.tokenId, true)
    },
    onSettled: () => void client.invalidateQueries({ queryKey: ['transcript', transcriptId] }),
  })
}

/** Remove a user-inserted paragraph break (clears the segment's
 * `starts_paragraph`; the segments themselves stay as they are). */
export function useRemoveParagraphBreak(transcriptId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (segmentId: string) => setParagraphBreak(segmentId, false),
    onSettled: () => void client.invalidateQueries({ queryKey: ['transcript', transcriptId] }),
  })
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
 * transcript. `layout` must be current. Returns the splits made.
 */
export async function reassignRangeSpeaker(
  layout: SegmentLayout,
  input: { startTokenId: string; endTokenId: string; speakerId: string | null },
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
    const [, tail] = await splitSegment(startSegmentId, input.startTokenId)
    splits.push({ atTokenId: input.startTokenId, from: startSegmentId, to: tail.id })
    startSegmentId = tail.id
  }
  // When the range sits in one segment, its end now lives in the tail.
  const endSegmentId = si === ei ? startSegmentId : segments[ei].id
  const endTokens = segments[ei].tokens
  const endAt = endTokens.findIndex((t) => t.id === input.endTokenId)
  if (endAt < endTokens.length - 1) {
    const after = endTokens[endAt + 1].id
    const [, tail] = await splitSegment(endSegmentId, after)
    splits.push({ atTokenId: after, from: endSegmentId, to: tail.id })
  }

  const covered = [
    startSegmentId,
    ...segments.slice(si + 1, ei).map((s) => s.id),
    ...(ei > si ? [endSegmentId] : []),
  ]
  for (const segmentId of covered) {
    await updateSegment(segmentId, { speaker_id: input.speakerId })
  }
  return splits
}

/** `reassignRangeSpeaker` as a mutation over the cached transcript. */
export function useReassignRangeSpeaker(transcript: Transcript | undefined) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      startTokenId: string
      endTokenId: string
      speakerId: string | null
    }) => {
      if (transcript) await reassignRangeSpeaker(transcript, input)
    },
    onSettled: () =>
      transcript && void client.invalidateQueries({ queryKey: ['transcript', transcript.id] }),
  })
}
