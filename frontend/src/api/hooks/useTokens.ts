import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../client'
import type { Transcript, Token } from './useTranscripts'

/** Replace any cached token whose id matches one in `tokens` with the
 * authoritative (server-returned) copy — folds a mutation's own response
 * straight into the cache the instant it succeeds, instead of waiting on a
 * separate `invalidateQueries` round-trip. */
function replaceTokens(transcript: Transcript, tokens: Token[]): Transcript {
  if (tokens.length === 0) return transcript
  const byId = new Map(tokens.map((t) => [t.id, t]))
  return {
    ...transcript,
    segments: transcript.segments.map((segment) => ({
      ...segment,
      tokens: segment.tokens.map((token) => byId.get(token.id) ?? token),
    })),
  }
}

/**
 * Applies an edit/delete/merge/split/highlight to the cached transcript
 * immediately (optimistic update). On success, `resultTokens` (when given)
 * folds the server's authoritative token(s) back into the cache right away;
 * `onSettled` still runs a full invalidation afterwards to reconcile any
 * other fields. On error it rolls back the optimistic change.
 */
function useOptimisticTranscriptMutation<TInput, TResult>(
  transcriptId: string,
  mutationFn: (input: TInput) => Promise<TResult>,
  applyOptimistic: (transcript: Transcript, input: TInput) => Transcript,
  options: {
    resultTokens?: (result: TResult) => Token[]
  } = {},
) {
  const client = useQueryClient()
  const queryKey = ['transcript', transcriptId]
  return useMutation({
    mutationFn,
    onMutate: async (input: TInput) => {
      await client.cancelQueries({ queryKey })
      const previous = client.getQueryData<Transcript>(queryKey)
      if (previous) client.setQueryData<Transcript>(queryKey, applyOptimistic(previous, input))
      return { previous }
    },
    onSuccess: (result) => {
      if (!options.resultTokens) return
      const tokens = options.resultTokens(result)
      client.setQueryData<Transcript>(queryKey, (current) =>
        current ? replaceTokens(current, tokens) : current,
      )
    },
    onError: (_err, _input, context) => {
      if (context?.previous) client.setQueryData(queryKey, context.previous)
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey })
    },
  })
}

/** Edit a single token's displayed text (`PATCH /tokens/{id}`). */
export function useEditToken(transcriptId: string) {
  return useOptimisticTranscriptMutation<{ tokenId: string; text: string }, Token>(
    transcriptId,
    async (input) =>
      unwrap(
        await api.PATCH('/tokens/{token_id}', {
          params: { path: { token_id: input.tokenId } },
          body: { edited_text: input.text },
        }),
      ),
    (transcript, input) => ({
      ...transcript,
      segments: transcript.segments.map((segment) => ({
        ...segment,
        tokens: segment.tokens.map((token) =>
          token.id === input.tokenId
            ? { ...token, edited_text: input.text, text: input.text }
            : token,
        ),
      })),
    }),
    { resultTokens: (result) => [result] },
  )
}

/** Soft-delete one or more tokens (`DELETE /tokens/{id}`); deleted tokens drop out of the transcript. */
export function useDeleteTokens(transcriptId: string) {
  return useOptimisticTranscriptMutation<{ tokenIds: string[] }, Token[]>(
    transcriptId,
    async (input) =>
      Promise.all(
        input.tokenIds.map(async (tokenId) =>
          unwrap(
            await api.DELETE('/tokens/{token_id}', {
              params: { path: { token_id: tokenId } },
            }),
          ),
        ),
      ),
    (transcript, input) => {
      const ids = new Set(input.tokenIds)
      return {
        ...transcript,
        segments: transcript.segments.map((segment) => ({
          ...segment,
          tokens: segment.tokens.filter((token) => !ids.has(token.id)),
        })),
      }
    },
  )
}

/** Toggle highlight on one or more tokens (`PATCH /tokens/{id}/highlight`) —
 * a display-only flag, so unlike delete/merge/split it never touches text,
 * timing, or the search vector. */
export function useHighlightTokens(transcriptId: string) {
  return useOptimisticTranscriptMutation<{ tokenIds: string[]; isHighlighted: boolean }, Token[]>(
    transcriptId,
    async (input) =>
      Promise.all(
        input.tokenIds.map(async (tokenId) =>
          unwrap(
            await api.PATCH('/tokens/{token_id}/highlight', {
              params: { path: { token_id: tokenId } },
              body: { is_highlighted: input.isHighlighted },
            }),
          ),
        ),
      ),
    (transcript, input) => {
      const ids = new Set(input.tokenIds)
      return {
        ...transcript,
        segments: transcript.segments.map((segment) => ({
          ...segment,
          tokens: segment.tokens.map((token) =>
            ids.has(token.id) ? { ...token, is_highlighted: input.isHighlighted } : token,
          ),
        })),
      }
    },
    { resultTokens: (result) => result },
  )
}

/**
 * Replace a selected range's text in one go (`POST /tokens/replace`). The
 * server diffs old vs new words so unchanged ones keep their timing; the
 * optimistic update just shows the typed words in place of the range until the
 * refetch brings back the real tokens. The range may span segments.
 */
export function useReplaceRange(transcriptId: string) {
  return useOptimisticTranscriptMutation<
    { startTokenId: string; endTokenId: string; tokenIds: string[]; text: string },
    Token[]
  >(
    transcriptId,
    async (input) =>
      unwrap(
        await api.POST('/tokens/replace', {
          body: {
            start_token_id: input.startTokenId,
            end_token_id: input.endTokenId,
            text: input.text,
          },
        }),
      ),
    (transcript, input) => {
      const ids = new Set(input.tokenIds)
      const words = input.text.split(/\s+/).filter(Boolean)
      let placed = false
      return {
        ...transcript,
        segments: transcript.segments.map((segment) => {
          const index = segment.tokens.findIndex((token) => ids.has(token.id))
          if (index === -1) return segment
          const tokens = segment.tokens.filter((token) => !ids.has(token.id))
          if (!placed) {
            placed = true
            const first = segment.tokens[index]
            tokens.splice(
              index,
              0,
              ...words.map((word, i) => ({
                ...first,
                id: `optimistic-replace-${first.id}-${i}`,
                original_text: word,
                edited_text: null,
                text: word,
              })),
            )
          }
          return { ...segment, tokens }
        }),
      }
    },
  )
}

/** Split one token into several (`POST /tokens/{id}/split`). */
export function useSplitToken(transcriptId: string) {
  return useOptimisticTranscriptMutation<{ tokenId: string; texts: string[] }, Token[]>(
    transcriptId,
    async (input) =>
      unwrap(
        await api.POST('/tokens/{token_id}/split', {
          params: { path: { token_id: input.tokenId } },
          body: {
            tokens: input.texts.map((text) => ({ text })),
          },
        }),
      ),
    (transcript, input) => ({
      ...transcript,
      segments: transcript.segments.map((segment) => {
        const index = segment.tokens.findIndex((token) => token.id === input.tokenId)
        if (index === -1) return segment
        const token = segment.tokens[index]
        const span = token.end_time - token.start_time
        const count = input.texts.length
        const placeholders: Token[] = input.texts.map((text, i) => ({
          id: `optimistic-split-${input.tokenId}-${i}`,
          segment_id: segment.id,
          original_text: text,
          edited_text: null,
          text,
          start_time: token.start_time + (span * i) / count,
          end_time: token.start_time + (span * (i + 1)) / count,
          is_highlighted: false,
        }))
        const tokens = [...segment.tokens]
        tokens.splice(index, 1, ...placeholders)
        return { ...segment, tokens }
      }),
    }),
  )
}

/** `POST /tokens/replace` as a plain call, for callers that keep their own
 * optimistic state (the transcript editor spike). */
export async function postReplaceRange(input: {
  startTokenId: string
  endTokenId: string
  text: string
}): Promise<Token[]> {
  return unwrap(
    await api.POST('/tokens/replace', {
      body: {
        start_token_id: input.startTokenId,
        end_token_id: input.endTokenId,
        text: input.text,
      },
    }),
  )
}
