import type { Token, Transcript } from '../../api/hooks/useTranscripts'

/** A segment's fields as the segment endpoints return them (no tokens). */
export interface SegmentFields {
  id: string
  speaker_id: string | null
  starts_paragraph: boolean
}

/**
 * Pure patches that fold one confirmed server write into a cached
 * `Transcript`, so the cache matches the server without refetching it. Each
 * returns `null` when the transcript doesn't contain what the write refers to
 * (the cache is out of date already); the caller then refetches instead.
 */

/** Swaps in the server's copy of individual tokens (e.g. after a highlight). */
export function patchTokens(transcript: Transcript, tokens: Token[]): Transcript | null {
  const byId = new Map(tokens.map((t) => [t.id, t]))
  let found = 0
  const segments = transcript.segments.map((segment) => ({
    ...segment,
    tokens: segment.tokens.map((token) => {
      const next = byId.get(token.id)
      if (!next) return token
      found++
      return next
    }),
  }))
  return found === byId.size ? { ...transcript, segments } : null
}

/** Replaces the visible tokens from `startTokenId` to `endTokenId` with the
 * range's tokens as `POST /tokens/replace` returned them. Every segment is
 * kept, even one left empty, as the server keeps it. */
export function replaceTokenRange(
  transcript: Transcript,
  startTokenId: string,
  endTokenId: string,
  tokens: Token[],
): Transcript | null {
  const flat = transcript.segments.flatMap((s) => s.tokens)
  const start = flat.findIndex((t) => t.id === startTokenId)
  const end = flat.findIndex((t) => t.id === endTokenId)
  if (start < 0 || end < start) return null
  const segmentIds = new Set(transcript.segments.map((s) => s.id))
  if (tokens.some((t) => !segmentIds.has(t.segment_id))) return null
  const next = [...flat.slice(0, start), ...tokens, ...flat.slice(end + 1)]
  return {
    ...transcript,
    segments: transcript.segments.map((segment) => ({
      ...segment,
      tokens: next.filter((t) => t.segment_id === segment.id),
    })),
  }
}

/** Updates one segment's speaker/paragraph flag from the server's summary. */
export function patchSegment(transcript: Transcript, fields: SegmentFields): Transcript | null {
  if (!transcript.segments.some((s) => s.id === fields.id)) return null
  return {
    ...transcript,
    segments: transcript.segments.map((segment) =>
      segment.id === fields.id
        ? { ...segment, speaker_id: fields.speaker_id, starts_paragraph: fields.starts_paragraph }
        : segment,
    ),
  }
}

/** Splits `head` at `atTokenId`: that token and every one after it move into
 * the new segment `tail`, placed right after `head`. */
export function splitSegmentAt(
  transcript: Transcript,
  head: SegmentFields,
  tail: SegmentFields,
  atTokenId: string,
): Transcript | null {
  const index = transcript.segments.findIndex((s) => s.id === head.id)
  if (index < 0) return null
  const segment = transcript.segments[index]
  const at = segment.tokens.findIndex((t) => t.id === atTokenId)
  if (at <= 0) return null
  const segments = [...transcript.segments]
  segments.splice(
    index,
    1,
    {
      ...segment,
      speaker_id: head.speaker_id,
      starts_paragraph: head.starts_paragraph,
      tokens: segment.tokens.slice(0, at),
    },
    {
      id: tail.id,
      speaker_id: tail.speaker_id,
      starts_paragraph: tail.starts_paragraph,
      tokens: segment.tokens.slice(at).map((t) => ({ ...t, segment_id: tail.id })),
    },
  )
  return { ...transcript, segments }
}
