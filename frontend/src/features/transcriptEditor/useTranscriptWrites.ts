import { useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { postReplaceRange, setTokenHighlight, setTokenTiming } from '../../api/hooks/useTokens'
import { setParagraphBreak, splitSegment, updateSegment } from '../../api/hooks/useTranscripts'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'
import { patchSegment, patchTokens, replaceTokenRange, splitSegmentAt } from './transcriptCache'
import type { SegmentApi } from './TranscriptEditor'

export interface TranscriptWrites {
  replaceRange: typeof postReplaceRange
  setHighlight: (tokenId: string, isHighlighted: boolean) => Promise<Token>
  setTiming: typeof setTokenTiming
  segmentApi: SegmentApi
}

/**
 * The transcript editor's server calls, each folding its confirmed result into
 * the cached transcript (`['transcript', id]`) as it lands — no refetch. The
 * editor builds its document from that cache only when it mounts, so without
 * this a remount (switching to the dual-pane layout, navigating back) would
 * show the transcript as it was before the edits. A write the cache can't
 * place (it was already out of date) falls back to refetching it.
 */
export function useTranscriptWrites(transcriptId: string | null): TranscriptWrites {
  const client = useQueryClient()
  return useMemo(() => {
    const queryKey = ['transcript', transcriptId]
    function patch(apply: (transcript: Transcript) => Transcript | null) {
      let outdated = false
      client.setQueryData<Transcript>(queryKey, (old) => {
        if (!old) return old
        const next = apply(old)
        if (!next) outdated = true
        return next ?? old
      })
      if (outdated) void client.invalidateQueries({ queryKey })
    }
    return {
      replaceRange: async (input) => {
        const tokens = await postReplaceRange(input)
        patch((t) => replaceTokenRange(t, input.startTokenId, input.endTokenId, tokens))
        return tokens
      },
      setHighlight: async (tokenId, isHighlighted) => {
        const token = await setTokenHighlight(tokenId, isHighlighted)
        patch((t) => patchTokens(t, [token]))
        return token
      },
      setTiming: async (tokenId, edges) => {
        const tokens = await setTokenTiming(tokenId, edges)
        patch((t) => patchTokens(t, tokens))
        return tokens
      },
      segmentApi: {
        split: async (segmentId, tokenId, startsParagraph) => {
          const result = await splitSegment(segmentId, tokenId, startsParagraph)
          const [head, tail] = result
          patch((t) => (head && tail ? splitSegmentAt(t, head, tail, tokenId) : null))
          return result
        },
        setParagraphBreak: async (segmentId, startsParagraph) => {
          const segment = await setParagraphBreak(segmentId, startsParagraph)
          patch((t) => patchSegment(t, segment))
          return segment
        },
        update: async (segmentId, body) => {
          const segment = await updateSegment(segmentId, body)
          patch((t) => patchSegment(t, segment))
          return segment
        },
      },
    }
  }, [client, transcriptId])
}
