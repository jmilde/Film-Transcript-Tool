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

/** `PATCH /tokens/{id}/highlight`: a display-only flag. */
export async function setTokenHighlight(tokenId: string, isHighlighted: boolean): Promise<Token> {
  return unwrap(
    await api.PATCH('/tokens/{token_id}/highlight', {
      params: { path: { token_id: tokenId } },
      body: { is_highlighted: isHighlighted },
    }),
  )
}
