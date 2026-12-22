import type { JSONContent } from '@tiptap/core'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'

/** One editor paragraph: a contiguous token run under one speaker. */
export interface EditorParagraph {
  speakerId: string | null
  /** Starts with a user paragraph break (its first segment's
   * `starts_paragraph`), as opposed to a speaker change. */
  userBreak: boolean
  tokens: Token[]
}

/**
 * Splits a transcript into the editor's paragraphs: a new paragraph at every
 * speaker change and at every segment flagged `starts_paragraph`. Unlike the
 * read-only viewer there's no automatic time-based chunking — paragraph
 * boundaries here are only the ones the data actually has, so each maps to a
 * real edit (Enter/Backspace) later.
 */
export function paragraphsOf(transcript: Transcript): EditorParagraph[] {
  const paragraphs: EditorParagraph[] = []
  for (const segment of transcript.segments) {
    if (segment.tokens.length === 0) continue
    const last = paragraphs[paragraphs.length - 1]
    if (last && last.speakerId === segment.speaker_id && !segment.starts_paragraph) {
      last.tokens.push(...segment.tokens)
    } else {
      paragraphs.push({
        speakerId: segment.speaker_id,
        userBreak: segment.starts_paragraph,
        tokens: [...segment.tokens],
      })
    }
  }
  return paragraphs
}

/** A paragraph's text as the server will see it: words joined by one space. */
export function normalizeText(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ')
}

export function tokensText(tokens: Token[]): string {
  return tokens.map((t) => t.text).join(' ')
}

/** Inline content for a token run: each word carries a `token` mark (id +
 * timing); the spaces between words are unmarked. */
export function tokensContent(tokens: Token[]): JSONContent[] {
  const content: JSONContent[] = []
  tokens.forEach((token, i) => {
    if (i > 0) content.push({ type: 'text', text: ' ' })
    content.push({
      type: 'text',
      text: token.text,
      marks: [
        {
          type: 'token',
          attrs: {
            id: token.id,
            start: token.start_time,
            end: token.end_time,
            segmentId: token.segment_id,
            highlighted: token.is_highlighted,
            estimated: token.timing_source === 'estimated',
          },
        },
      ],
    })
  })
  return content
}

let nextKey = 0

/** Paragraph attrs: a client-side `key` (stable across saves, unlike the
 * token ids at its edges), the server ids bounding it for range-replace, and
 * the text last confirmed by the server, to tell which paragraphs are dirty. */
export function paragraphAttrs(paragraph: EditorParagraph) {
  nextKey += 1
  return {
    key: `p${nextKey}`,
    speakerId: paragraph.speakerId,
    userBreak: paragraph.userBreak,
    firstTokenId: paragraph.tokens[0]?.id ?? null,
    lastTokenId: paragraph.tokens[paragraph.tokens.length - 1]?.id ?? null,
    savedText: tokensText(paragraph.tokens),
  }
}

export function transcriptToDoc(transcript: Transcript): JSONContent {
  return {
    type: 'doc',
    content: paragraphsOf(transcript).map((paragraph) => ({
      type: 'transcriptParagraph',
      attrs: paragraphAttrs(paragraph),
      content: tokensContent(paragraph.tokens),
    })),
  }
}
