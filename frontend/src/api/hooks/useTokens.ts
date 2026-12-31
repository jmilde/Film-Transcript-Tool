import { api, unwrap } from '../client'
import type { Token } from './useTranscripts'

/**
 * Plain token calls for the transcript editor, which keeps its own optimistic
 * state (the document being typed into). `useTranscriptWrites` wraps them to
 * fold each result into the cached transcript.
 */

/** `POST /tokens/replace`: replace a token range's text, keeping unchanged
 * words (and their timing). */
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

/** `PATCH /tokens/{id}/timing`: set a word's start and/or end by hand (one
 * edge alone keeps its duration). Returns the word plus the typed words
 * around it, whose estimated timing the server re-estimated. */
export async function setTokenTiming(
  tokenId: string,
  edges: { start_time?: number; end_time?: number },
): Promise<Token[]> {
  return unwrap(
    await api.PATCH('/tokens/{token_id}/timing', {
      params: { path: { token_id: tokenId } },
      body: edges,
    }),
  )
}

/** `POST /tokens/highlight`: highlight (or clear) every visible word from
 * `startTokenId` to `endTokenId` in one atomic request — all of them change
 * or none do. Returns the range's words afterwards. */
export async function setRangeHighlight(input: {
  startTokenId: string
  endTokenId: string
  isHighlighted: boolean
}): Promise<Token[]> {
  return unwrap(
    await api.POST('/tokens/highlight', {
      body: {
        start_token_id: input.startTokenId,
        end_token_id: input.endTokenId,
        is_highlighted: input.isHighlighted,
      },
    }),
  )
}
