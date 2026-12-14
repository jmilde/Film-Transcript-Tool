import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TranscriptViewer } from './TranscriptViewer'
import { usePlaybackStore } from '../../store/playback'
import { useSelectionStore } from '../../store/selection'
import { useDocumentPanelStore } from '../../store/documentPanel'
import { useCommentsStore } from '../../store/comments'
import { server } from '../../test/server'
import type { Speaker } from '../../api/hooks/useSpeakers'
import type { Token, Transcript } from '../../api/hooks/useTranscripts'

const SPEAKER: Speaker = {
  id: 'spk-1',
  video_id: 'vid-1',
  provider_identifier: 'spk_0',
  name: 'Jordan',
  color: null,
}

const OTHER_SPEAKER: Speaker = {
  id: 'spk-2',
  video_id: 'vid-1',
  provider_identifier: 'spk_1',
  name: 'Alex',
  color: null,
}

const TRANSCRIPT: Transcript = {
  id: 't-1',
  video_id: 'vid-1',
  language: 'en',
  type: 'original',
  created_at: '2026-01-01T00:00:00Z',
  segments: [
    {
      id: 'seg-1',
      speaker_id: 'spk-1',
      starts_paragraph: false,
      tokens: [
        {
          id: 'tok-a',
          segment_id: 'seg-1',
          original_text: 'Hello',
          edited_text: null,
          text: 'Hello',
          start_time: 0,
          end_time: 1,
          is_highlighted: false,
        },
        {
          id: 'tok-b',
          segment_id: 'seg-1',
          original_text: 'world',
          edited_text: null,
          text: 'world',
          start_time: 1,
          end_time: 2,
          is_highlighted: false,
        },
        {
          id: 'tok-c',
          segment_id: 'seg-1',
          original_text: 'again',
          edited_text: null,
          text: 'again',
          start_time: 2,
          end_time: 3,
          is_highlighted: false,
        },
      ],
    },
  ],
}

beforeEach(() => {
  usePlaybackStore.getState().reset()
  usePlaybackStore.setState({ autoFollow: true })
  useSelectionStore.getState().clear()
  useSelectionStore.setState({ revealRequest: null })
  useDocumentPanelStore.setState({ isOpen: false, pendingInsert: null })
  useCommentsStore.setState({ selectedId: null, hoveredId: null })

  // jsdom reports 0 for clientHeight/offsetHeight (no real layout), which
  // makes @tanstack/react-virtual compute zero visible rows — stubbed here
  // rather than globally in src/test/setup.ts (every shim there polyfills a
  // *missing* API; this instead overrides an *existing* jsdom value, which
  // could change behavior in unrelated tests — Radix popovers,
  // react-resizable-panels, ProseMirror — if done globally). A generous
  // viewport plus a plausible row height means every fixture in this file
  // (a handful of tokens/chunks) renders without needing a scroll.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete (navigator.clipboard as { write?: unknown }).write
})

/** Fires the mousedown/mouseup pair a plain click produces. The resulting
 * edit/seek is deferred (see TranscriptViewer's click-vs-double-click
 * handling), so callers await the result with `findBy*`/`waitFor` rather
 * than asserting synchronously right after. */
function clickToken(el: HTMLElement) {
  fireEvent.mouseDown(el)
  fireEvent.mouseUp(document)
}

/** Fires a realistic double-click sequence — two full click cycles plus the
 * browser's own `dblclick` event — so the first click's deferred single-click
 * action is actually exercised and cancelled, instead of only dispatching a
 * bare `dblclick` event with no preceding clicks. */
function doubleClickToken(el: HTMLElement) {
  clickToken(el)
  clickToken(el)
  fireEvent.dblClick(el)
}

function renderViewer(onPlaySelection = vi.fn(), canEdit = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <TranscriptViewer
        transcript={TRANSCRIPT}
        speakers={[SPEAKER]}
        isLoading={false}
        onSeekToken={vi.fn()}
        onPlaySelection={onPlaySelection}
        onPlayFrom={vi.fn()}
        canEdit={canEdit}
        videoId="vid-1"
      />
    </QueryClientProvider>,
  )
}

describe('TranscriptViewer', () => {
  it('highlights the token matching the current playback time', () => {
    usePlaybackStore.setState({ currentTime: 1.5 })
    renderViewer()

    expect(screen.getAllByText('Jordan').length).toBeGreaterThan(0)
    expect(screen.getByText('world')).toHaveClass('bg-info-subtle')
    expect(screen.getByText('Hello')).not.toHaveClass('bg-info-subtle')
  })

  it('seeks the video on a plain click for a viewer', async () => {
    const onSeekToken = vi.fn()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={TRANSCRIPT}
          speakers={[SPEAKER]}
          isLoading={false}
          onSeekToken={onSeekToken}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={false}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    clickToken(screen.getByText('world'))
    await waitFor(() => expect(onSeekToken).toHaveBeenCalledWith(1))
  })

  it('plays from a token on double-click', () => {
    const onPlayFrom = vi.fn()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={TRANSCRIPT}
          speakers={[SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={onPlayFrom}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    doubleClickToken(screen.getByText('world'))
    expect(onPlayFrom).toHaveBeenCalledWith(1)
  })

  it('does not also open an inline edit after a double-click', async () => {
    renderViewer()

    doubleClickToken(screen.getByText('world'))

    // Give the first click's deferred edit action a chance to fire if it
    // weren't properly cancelled by the second click/dblclick.
    await new Promise((r) => setTimeout(r, 300))
    expect(screen.queryByDisplayValue('world')).not.toBeInTheDocument()
  })

  it('toggles auto-follow', async () => {
    renderViewer()

    const checkbox = screen.getByLabelText('Auto-follow')
    expect(checkbox).toBeChecked()
    await userEvent.click(checkbox)
    expect(usePlaybackStore.getState().autoFollow).toBe(false)
  })

  it('shows an empty state when there is no transcript', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={undefined}
          speakers={[]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )
    expect(screen.getByText('No transcript available yet.')).toBeInTheDocument()
  })

  it('shows an animated loading placeholder while loading', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={undefined}
          speakers={[]}
          isLoading={true}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('status', { name: 'Loading transcript' })).toHaveClass('animate-pulse')
    expect(screen.queryByText('No transcript available yet.')).not.toBeInTheDocument()
  })

  it('drag-selects a token range and shows text + in/out timecodes', () => {
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseEnter(screen.getByText('again'))
    fireEvent.mouseUp(document)

    expect(screen.getByText('"Hello world again"')).toBeInTheDocument()
    expect(screen.getByText('0:00 – 0:03')).toBeInTheDocument()
    expect(screen.getByText('Hello')).toHaveClass('bg-brand-subtle')
    expect(screen.getByText('again')).toHaveClass('bg-brand-subtle')
  })

  it('plays the selection when "Play selection" is clicked', async () => {
    const onPlaySelection = vi.fn()
    renderViewer(onPlaySelection)

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Play selection' }))
    expect(onPlaySelection).toHaveBeenCalledWith(0, 2)
  })

  it('copies the selected text to the clipboard', async () => {
    renderViewer()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('Hello world')
  })

  it('also writes a clip marker HTML entry when the Clipboard write API is available', async () => {
    class FakeClipboardItem {
      data: Record<string, Blob>
      constructor(data: Record<string, Blob>) {
        this.data = data
      }
    }
    const write = vi.fn(async (_items: unknown[]) => {})
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    navigator.clipboard.write = write

    renderViewer()
    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Copy' }))

    expect(write).toHaveBeenCalledTimes(1)
    const item = write.mock.calls[0]?.[0]?.[0] as FakeClipboardItem
    expect(await item.data['text/plain']?.text()).toBe('Hello world')
    const html = await item.data['text/html']?.text()
    expect(html).toContain('data-clip-block')
    expect(html).toContain('transcriptId="t-1"')
    expect(html).toContain('videoId="vid-1"')
    expect(html).toContain('startTokenId="tok-a"')
    expect(html).toContain('endTokenId="tok-b"')
    expect(html).toContain('excerpt="Hello world"')
    expect(html).toContain('>Hello world<')
  })

  it('clears the selection', async () => {
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)
    expect(screen.getByText('"Hello world"')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByText('"Hello world"')).not.toBeInTheDocument()
  })

  it('edits a token via a plain click (editor)', async () => {
    let body: unknown
    server.use(
      http.patch('http://localhost:8000/tokens/tok-b', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({
          id: 'tok-b',
          segment_id: 'seg-1',
          original_text: 'world',
          edited_text: 'earth',
          text: 'earth',
          start_time: 1,
          end_time: 2,
        })
      }),
    )
    renderViewer()

    clickToken(screen.getByText('world'))
    const input = await screen.findByDisplayValue('world')
    fireEvent.change(input, { target: { value: 'earth' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(body).toEqual({ edited_text: 'earth' }))
  })

  it('escape cancels an in-progress edit without sending a request', async () => {
    let called = false
    server.use(
      http.patch('http://localhost:8000/tokens/tok-b', () => {
        called = true
        return HttpResponse.json({})
      }),
    )
    renderViewer()

    clickToken(screen.getByText('world'))
    const input = await screen.findByDisplayValue('world')
    fireEvent.change(input, { target: { value: 'earth' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.getByText('world')).toBeInTheDocument()
    expect(called).toBe(false)
  })

  it('commits an in-progress edit on Ctrl/Cmd+S', async () => {
    let body: unknown
    server.use(
      http.patch('http://localhost:8000/tokens/tok-b', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({
          id: 'tok-b',
          segment_id: 'seg-1',
          original_text: 'world',
          edited_text: 'earth',
          text: 'earth',
          start_time: 1,
          end_time: 2,
        })
      }),
    )
    renderViewer()

    clickToken(screen.getByText('world'))
    const input = await screen.findByDisplayValue('world')
    fireEvent.change(input, { target: { value: 'earth' } })
    fireEvent.keyDown(document, { key: 's', metaKey: true })

    await waitFor(() => expect(body).toEqual({ edited_text: 'earth' }))
  })

  it('deletes a token by clearing its text', async () => {
    let requested = false
    server.use(
      http.delete('http://localhost:8000/tokens/tok-c', () => {
        requested = true
        return HttpResponse.json({
          id: 'tok-c',
          segment_id: 'seg-1',
          original_text: 'again',
          edited_text: null,
          text: 'again',
          start_time: 2,
          end_time: 3,
        })
      }),
    )
    renderViewer()

    clickToken(screen.getByText('again'))
    const input = await screen.findByDisplayValue('again')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(requested).toBe(true))
  })

  it('splits a token by typing a space', async () => {
    let body: unknown
    server.use(
      http.post('http://localhost:8000/tokens/tok-a/split', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json([
          {
            id: 'tok-a1',
            segment_id: 'seg-1',
            original_text: 'He',
            edited_text: null,
            text: 'He',
            start_time: 0,
            end_time: 0.5,
          },
          {
            id: 'tok-a2',
            segment_id: 'seg-1',
            original_text: 'llo',
            edited_text: null,
            text: 'llo',
            start_time: 0.5,
            end_time: 1,
          },
        ])
      }),
    )
    renderViewer()

    clickToken(screen.getByText('Hello'))
    const input = await screen.findByDisplayValue('Hello')
    fireEvent.change(input, { target: { value: 'He llo' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(body).toEqual({
        tokens: [{ text: 'He' }, { text: 'llo' }],
      }),
    )
  })

  it('deletes the whole selection by clearing the Edit draft to empty', async () => {
    const deleted: string[] = []
    server.use(
      http.delete('http://localhost:8000/tokens/:tokenId', ({ params }) => {
        deleted.push(params.tokenId as string)
        return HttpResponse.json({})
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const mergeInput = screen.getByDisplayValue('Hello world')
    fireEvent.change(mergeInput, { target: { value: '' } })
    await userEvent.click(screen.getByText('Confirm'))

    await waitFor(() => expect(deleted.sort()).toEqual(['tok-a', 'tok-b']))
  })

  it('deletes the whole selection on Backspace', async () => {
    const deleted: string[] = []
    server.use(
      http.delete('http://localhost:8000/tokens/:tokenId', ({ params }) => {
        deleted.push(params.tokenId as string)
        return HttpResponse.json({})
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    fireEvent.keyDown(document, { key: 'Backspace' })

    await waitFor(() => expect(deleted.sort()).toEqual(['tok-a', 'tok-b']))
  })

  it('does not delete on Backspace while a draft input is focused', async () => {
    let mergeCalled = false
    server.use(
      http.post('http://localhost:8000/tokens/merge', () => {
        mergeCalled = true
        return HttpResponse.json({})
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const mergeInput = screen.getByDisplayValue('Hello world')
    fireEvent.keyDown(mergeInput, { key: 'Backspace' })

    // The input itself should still be there (draft not dismissed) and no
    // deletion or merge was triggered by the keystroke.
    expect(screen.getByDisplayValue('Hello world')).toBeInTheDocument()
    expect(mergeCalled).toBe(false)
  })

  it('shows Edit for a cross-segment selection but does not merge non-empty replacement text', async () => {
    let mergeCalled = false
    server.use(
      http.post('http://localhost:8000/tokens/merge', () => {
        mergeCalled = true
        return HttpResponse.json({})
      }),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const crossSegmentTranscript: Transcript = {
      ...TRANSCRIPT,
      segments: [
        {
          id: 'seg-1',
          speaker_id: 'spk-1',
          starts_paragraph: false,
          tokens: [TRANSCRIPT.segments[0].tokens[0]],
        },
        {
          id: 'seg-2',
          speaker_id: 'spk-1',
          starts_paragraph: false,
          tokens: [{ ...TRANSCRIPT.segments[0].tokens[1], segment_id: 'seg-2' }],
        },
      ],
    }
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={crossSegmentTranscript}
          speakers={[SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const mergeInput = screen.getByDisplayValue('Hello world')
    fireEvent.change(mergeInput, { target: { value: "don't" } })
    await userEvent.click(screen.getByText('Confirm'))

    await new Promise((r) => setTimeout(r, 10))
    expect(mergeCalled).toBe(false)
    // The draft stays open since there's no valid destination for the merge.
    expect(screen.getByDisplayValue("don't")).toBeInTheDocument()
  })

  it('merges the selection via the Edit button', async () => {
    let body: unknown
    server.use(
      http.post('http://localhost:8000/tokens/merge', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({
          id: 'tok-merged',
          segment_id: 'seg-1',
          original_text: "don't",
          edited_text: null,
          text: "don't",
          start_time: 0,
          end_time: 2,
        })
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const mergeInput = screen.getByDisplayValue('Hello world')
    fireEvent.change(mergeInput, { target: { value: "don't" } })
    await userEvent.click(screen.getByText('Confirm'))

    await waitFor(() =>
      expect(body).toEqual({
        tokens: [{ token_id: 'tok-a' }, { token_id: 'tok-b' }],
        text: "don't",
      }),
    )
  })

  it('sends a highlight request for each selected token via the toolbar', async () => {
    const requests: { tokenId: string; body: unknown }[] = []
    server.use(
      http.patch('http://localhost:8000/tokens/:tokenId/highlight', async ({ request, params }) => {
        const body = await request.json()
        requests.push({ tokenId: params.tokenId as string, body })
        return HttpResponse.json({
          id: params.tokenId,
          segment_id: 'seg-1',
          original_text: 'x',
          edited_text: null,
          text: 'x',
          start_time: 0,
          end_time: 1,
          is_highlighted: (body as { is_highlighted: boolean }).is_highlighted,
        })
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Highlight' }))

    await waitFor(() =>
      expect(requests).toEqual([
        { tokenId: 'tok-a', body: { is_highlighted: true } },
        { tokenId: 'tok-b', body: { is_highlighted: true } },
      ]),
    )
  })

  it('shows a pastel-orange background for already-highlighted tokens, and offers to remove it', async () => {
    // Past every token's range so none is the "active/playing" token — that
    // state outranks highlight in the bg cascade and would otherwise mask it.
    usePlaybackStore.setState({ currentTime: 10 })
    const highlightedTranscript: Transcript = {
      ...TRANSCRIPT,
      segments: [
        {
          ...TRANSCRIPT.segments[0],
          tokens: TRANSCRIPT.segments[0].tokens.map((t) =>
            t.id === 'tok-a' || t.id === 'tok-b' ? { ...t, is_highlighted: true } : t,
          ),
        },
      ],
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={highlightedTranscript}
          speakers={[SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    expect(screen.getByText('Hello')).toHaveClass('bg-highlight-subtle')
    expect(screen.getByText('again')).not.toHaveClass('bg-highlight-subtle')

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)
    expect(screen.getByRole('button', { name: 'Remove highlight' })).toBeInTheDocument()
  })

  it('creates a comment for the selection via the Comment button', async () => {
    let body: unknown
    server.use(
      http.post('http://localhost:8000/transcripts/t-1/comments', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({
          id: 'c-1',
          transcript_id: 't-1',
          created_by: 'user-a',
          text: 'Check this',
          resolved: false,
          start_token_id: 'tok-a',
          end_token_id: 'tok-b',
          in_time: 0,
          out_time: 2,
          created_at: '2026-01-01T00:00:00Z',
          replies: [],
        })
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Comment' }))
    const commentInput = screen.getByRole('textbox')
    fireEvent.change(commentInput, { target: { value: 'Check this' } })
    await userEvent.click(screen.getByText('Confirm'))

    await waitFor(() =>
      expect(body).toEqual({ start_token_id: 'tok-a', end_token_id: 'tok-b', text: 'Check this' }),
    )
  })

  it('queues a clip insert for the selection via the Add to Document button', async () => {
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    await userEvent.click(screen.getByRole('button', { name: 'Add to Document' }))

    expect(useDocumentPanelStore.getState().pendingInsert).toEqual({
      transcriptId: 't-1',
      videoId: 'vid-1',
      startTokenId: 'tok-a',
      endTokenId: 'tok-b',
    })
    expect(useDocumentPanelStore.getState().isOpen).toBe(true)
    expect(useSelectionStore.getState().range).toBeNull()
  })

  it('underlines tokens covered by a comment, success-colored once resolved', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={TRANSCRIPT}
          speakers={[SPEAKER]}
          comments={[
            {
              id: 'c-1',
              created_by: 'user-a',
              text: 'note',
              resolved: false,
              anchor: {
                kind: 'transcript',
                transcript_id: 't-1',
                start_token_id: 'tok-a',
                end_token_id: 'tok-a',
                in_time: 0,
                out_time: 1,
              },
              created_at: '2026-01-01T00:00:00Z',
              replies: [],
            },
            {
              id: 'c-2',
              created_by: 'user-a',
              text: 'done',
              resolved: true,
              anchor: {
                kind: 'transcript',
                transcript_id: 't-1',
                start_token_id: 'tok-c',
                end_token_id: 'tok-c',
                in_time: 2,
                out_time: 3,
              },
              created_at: '2026-01-01T00:00:00Z',
              replies: [],
            },
          ]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    expect(screen.getByText('Hello')).toHaveClass('decoration-warning')
    expect(screen.getByText('again')).toHaveClass('decoration-success')
    expect(screen.getByText('world')).not.toHaveClass('decoration-warning')
  })

  it('selects the comment covering a clicked token, and clears it for a plain token', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={TRANSCRIPT}
          speakers={[SPEAKER]}
          comments={[
            {
              id: 'c-1',
              created_by: 'user-a',
              text: 'note',
              resolved: false,
              anchor: {
                kind: 'transcript',
                transcript_id: 't-1',
                start_token_id: 'tok-a',
                end_token_id: 'tok-a',
                in_time: 0,
                out_time: 1,
              },
              created_at: '2026-01-01T00:00:00Z',
              replies: [],
            },
          ]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    clickToken(screen.getByText('Hello'))
    await waitFor(() => expect(useCommentsStore.getState().selectedId).toBe('c-1'))

    clickToken(screen.getByText('world'))
    await waitFor(() => expect(useCommentsStore.getState().selectedId).toBeNull())
  })

  it('groups consecutive same-speaker segments under a single header', () => {
    const transcript: Transcript = {
      ...TRANSCRIPT,
      segments: [
        {
          id: 'seg-1',
          speaker_id: 'spk-1',
          starts_paragraph: false,
          tokens: [TRANSCRIPT.segments[0].tokens[0]],
        },
        {
          id: 'seg-2',
          speaker_id: 'spk-1',
          starts_paragraph: false,
          tokens: [TRANSCRIPT.segments[0].tokens[1]],
        },
        {
          id: 'seg-3',
          speaker_id: 'spk-2',
          starts_paragraph: false,
          tokens: [TRANSCRIPT.segments[0].tokens[2]],
        },
      ],
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={transcript}
          speakers={[SPEAKER, OTHER_SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    // One speaker picker per group (not per segment) proves the grouping
    // logic combined the two consecutive Jordan segments under one header.
    const speakerPickers = screen.getAllByRole('combobox', { name: 'Speaker' })
    expect(speakerPickers).toHaveLength(2)
    expect(speakerPickers[0]).toHaveTextContent('Jordan')
    expect(speakerPickers[1]).toHaveTextContent('Alex')
    expect(screen.getByText('Hello')).toBeInTheDocument()
    expect(screen.getByText('world')).toBeInTheDocument()
    expect(screen.getByText('again')).toBeInTheDocument()
  })

  it('reassigns a segment group to a different speaker via the picker', async () => {
    const requests: { segmentId: string; body: unknown }[] = []
    server.use(
      http.patch('http://localhost:8000/segments/:segmentId', async ({ request, params }) => {
        const body = await request.json()
        requests.push({ segmentId: params.segmentId as string, body })
        return HttpResponse.json({
          id: params.segmentId,
          speaker_id: (body as { speaker_id: string }).speaker_id,
        })
      }),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={TRANSCRIPT}
          speakers={[SPEAKER, OTHER_SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    await userEvent.click(screen.getByRole('combobox', { name: 'Speaker' }))
    await userEvent.click(await screen.findByRole('option', { name: 'Alex' }))

    await waitFor(() =>
      expect(requests).toEqual([{ segmentId: 'seg-1', body: { speaker_id: 'spk-2' } }]),
    )
  })

  it('starts a new paragraph mid-segment by splitting with the paragraph flag', async () => {
    const requests: { segmentId: string; body: unknown }[] = []
    server.use(
      http.post('http://localhost:8000/segments/:segmentId/split', async ({ request, params }) => {
        requests.push({ segmentId: params.segmentId as string, body: await request.json() })
        return HttpResponse.json([
          { id: 'seg-1', speaker_id: 'spk-1', starts_paragraph: false },
          { id: 'seg-new', speaker_id: 'spk-1', starts_paragraph: true },
        ])
      }),
    )
    renderViewer()

    fireEvent.mouseDown(screen.getByText('world'))
    fireEvent.mouseEnter(screen.getByText('again'))
    fireEvent.mouseUp(document)
    await userEvent.click(screen.getByRole('button', { name: 'New paragraph here' }))

    await waitFor(() =>
      expect(requests).toEqual([
        { segmentId: 'seg-1', body: { token_id: 'tok-b', starts_paragraph: true } },
      ]),
    )
  })

  it('does not offer a new paragraph when the selection already starts one', () => {
    renderViewer()

    fireEvent.mouseDown(screen.getByText('Hello'))
    fireEvent.mouseEnter(screen.getByText('world'))
    fireEvent.mouseUp(document)

    expect(screen.queryByRole('button', { name: 'New paragraph here' })).not.toBeInTheDocument()
  })

  function renderSegments(segments: Transcript['segments']) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={{ ...TRANSCRIPT, segments }}
          speakers={[SPEAKER, OTHER_SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )
  }
  const [HELLO, WORLD, AGAIN] = TRANSCRIPT.segments[0].tokens

  it('flags an existing segment instead of splitting when the word already starts one', async () => {
    const requests: { segmentId: string; body: unknown }[] = []
    server.use(
      http.patch('http://localhost:8000/segments/:segmentId', async ({ request, params }) => {
        requests.push({ segmentId: params.segmentId as string, body: await request.json() })
        return HttpResponse.json({
          id: params.segmentId,
          speaker_id: 'spk-1',
          starts_paragraph: true,
        })
      }),
    )
    // Two unflagged segments flow as one paragraph: "Hello | world again".
    renderSegments([
      { id: 'seg-1', speaker_id: 'spk-1', starts_paragraph: false, tokens: [HELLO] },
      {
        id: 'seg-2',
        speaker_id: 'spk-1',
        starts_paragraph: false,
        tokens: [
          { ...WORLD, segment_id: 'seg-2' },
          { ...AGAIN, segment_id: 'seg-2' },
        ],
      },
    ])

    fireEvent.mouseDown(screen.getByText('world'))
    fireEvent.mouseEnter(screen.getByText('again'))
    fireEvent.mouseUp(document)
    await userEvent.click(screen.getByRole('button', { name: 'New paragraph here' }))

    await waitFor(() =>
      expect(requests).toEqual([{ segmentId: 'seg-2', body: { starts_paragraph: true } }]),
    )
  })

  it('removes a user paragraph break, but offers no join for speaker or plain segment boundaries', async () => {
    const requests: { segmentId: string; body: unknown }[] = []
    server.use(
      http.patch('http://localhost:8000/segments/:segmentId', async ({ request, params }) => {
        requests.push({ segmentId: params.segmentId as string, body: await request.json() })
        return HttpResponse.json({
          id: params.segmentId,
          speaker_id: 'spk-1',
          starts_paragraph: false,
        })
      }),
    )
    renderSegments([
      { id: 'seg-1', speaker_id: 'spk-1', starts_paragraph: false, tokens: [HELLO] },
      {
        id: 'seg-2',
        speaker_id: 'spk-1',
        starts_paragraph: true,
        tokens: [{ ...WORLD, segment_id: 'seg-2' }],
      },
      {
        id: 'seg-3',
        speaker_id: 'spk-2',
        starts_paragraph: false,
        tokens: [{ ...AGAIN, segment_id: 'seg-3' }],
      },
    ])

    const joins = screen.getAllByRole('button', { name: 'Join with previous paragraph' })
    expect(joins).toHaveLength(1)
    await userEvent.click(joins[0])

    await waitFor(() =>
      expect(requests).toEqual([{ segmentId: 'seg-2', body: { starts_paragraph: false } }]),
    )
  })

  it('changes the speaker of a range in the middle of a paragraph', async () => {
    const calls: string[] = []
    let nextId = 0
    server.use(
      http.post('http://localhost:8000/segments/:segmentId/split', async ({ request, params }) => {
        const body = (await request.json()) as { token_id: string }
        calls.push(`split ${params.segmentId as string} at ${body.token_id}`)
        nextId += 1
        return HttpResponse.json([
          { id: params.segmentId, speaker_id: 'spk-1' },
          { id: `seg-new-${nextId}`, speaker_id: 'spk-1' },
        ])
      }),
      http.patch('http://localhost:8000/segments/:segmentId', async ({ request, params }) => {
        const body = (await request.json()) as { speaker_id: string }
        calls.push(`speaker ${params.segmentId as string} = ${body.speaker_id}`)
        return HttpResponse.json({ id: params.segmentId, speaker_id: body.speaker_id })
      }),
    )
    const transcript: Transcript = {
      ...TRANSCRIPT,
      segments: [
        {
          ...TRANSCRIPT.segments[0],
          tokens: [
            ...TRANSCRIPT.segments[0].tokens,
            {
              ...TRANSCRIPT.segments[0].tokens[2],
              id: 'tok-d',
              text: 'friend',
              start_time: 3,
              end_time: 4,
            },
          ],
        },
      ],
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={transcript}
          speakers={[SPEAKER, OTHER_SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )

    fireEvent.mouseDown(screen.getByText('world'))
    fireEvent.mouseEnter(screen.getByText('again'))
    fireEvent.mouseUp(document)
    await userEvent.click(screen.getByRole('button', { name: 'Change speaker…' }))
    await userEvent.click(
      within(screen.getByRole('group', { name: 'Choose speaker' })).getByRole('button', {
        name: 'Alex',
      }),
    )

    // Split off "world again" from "Hello", then "friend" from it, and credit
    // only the middle piece.
    await waitFor(() =>
      expect(calls).toEqual([
        'split seg-1 at tok-b',
        'split seg-new-1 at tok-d',
        'speaker seg-new-1 = spk-2',
      ]),
    )
  })

  it('searches within the transcript and steps through matches', async () => {
    renderViewer()

    await userEvent.click(screen.getByRole('button', { name: 'Search transcript' }))
    await userEvent.type(screen.getByPlaceholderText('Find in transcript…'), 'o')

    expect(screen.getByText('1/2')).toBeInTheDocument()
    expect(screen.getByText('Hello')).toHaveClass('bg-warning')

    await userEvent.click(screen.getByRole('button', { name: 'Next match' }))
    expect(screen.getByText('2/2')).toBeInTheDocument()
    expect(screen.getByText('world')).toHaveClass('bg-warning')

    await userEvent.click(screen.getByRole('button', { name: 'Close search' }))
    expect(screen.queryByPlaceholderText('Find in transcript…')).not.toBeInTheDocument()
  })

  describe('viewer role (canEdit=false)', () => {
    it('double-click plays from that point rather than editing', async () => {
      const onPlayFrom = vi.fn()
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <TranscriptViewer
            transcript={TRANSCRIPT}
            speakers={[SPEAKER]}
            isLoading={false}
            onSeekToken={vi.fn()}
            onPlaySelection={vi.fn()}
            onPlayFrom={onPlayFrom}
            canEdit={false}
            videoId="vid-1"
          />
        </QueryClientProvider>,
      )

      doubleClickToken(screen.getByText('world'))

      expect(onPlayFrom).toHaveBeenCalledWith(1)
      await new Promise((r) => setTimeout(r, 300))
      expect(screen.queryByDisplayValue('world')).not.toBeInTheDocument()
    })

    it('hides Edit, Comment, and Add to Document from the selection toolbar, keeping Play/Copy', () => {
      renderViewer(vi.fn(), false)

      fireEvent.mouseDown(screen.getByText('Hello'))
      fireEvent.mouseEnter(screen.getByText('world'))
      fireEvent.mouseUp(document)

      expect(screen.getByRole('button', { name: 'Play selection' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Comment' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Add to Document' })).not.toBeInTheDocument()
    })
  })
})

describe('TranscriptViewer virtualization', () => {
  // One segment, each token 31s after the previous and ending in a period —
  // `chunkTokens` breaks at a sentence boundary once 30s have elapsed, so
  // every token here lands in its own chunk row, giving the virtualizer
  // 100+ rows to actually virtualize over (the other fixtures in this file
  // are all small enough to render in full regardless of virtualization).
  function longToken(i: number): Token {
    return {
      id: `long-${i}`,
      segment_id: 'seg-1',
      original_text: `w${i}.`,
      edited_text: null,
      text: `w${i}.`,
      start_time: i * 31,
      end_time: i * 31 + 1,
      is_highlighted: false,
    }
  }

  const LONG_TRANSCRIPT: Transcript = {
    id: 't-1',
    video_id: 'vid-1',
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments: [
      {
        id: 'seg-1',
        speaker_id: 'spk-1',
        starts_paragraph: false,
        tokens: Array.from({ length: 100 }, (_, i) => longToken(i)),
      },
    ],
  }

  function renderLongViewer() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <TranscriptViewer
          transcript={LONG_TRANSCRIPT}
          speakers={[SPEAKER]}
          isLoading={false}
          onSeekToken={vi.fn()}
          onPlaySelection={vi.fn()}
          onPlayFrom={vi.fn()}
          canEdit={true}
          videoId="vid-1"
        />
      </QueryClientProvider>,
    )
  }

  it('does not mount tokens far outside the viewport', () => {
    renderLongViewer()
    expect(screen.queryByText('w99.')).not.toBeInTheDocument()
  })

  it('keeps the active/playing token mounted regardless of scroll position', () => {
    renderLongViewer()
    act(() => {
      usePlaybackStore.setState({ currentTime: 99 * 31 + 0.5 })
    })
    expect(screen.getByText('w99.')).toHaveClass('bg-info-subtle')
  })

  it('keeps both selection endpoints mounted after Cmd/Ctrl+A selects the whole transcript', () => {
    renderLongViewer()
    const container = screen.getByText('w0.').closest('[tabindex="0"]')
    if (!container) throw new Error('scroll container not found')

    fireEvent.keyDown(container, { key: 'a', metaKey: true })

    // Without both endpoints pinned, the far one has no live ref and the
    // popup-positioning effect hides the toolbar entirely — the regression
    // virtualization would otherwise introduce for a transcript-wide
    // selection.
    expect(screen.getByRole('button', { name: 'Play selection' })).toBeInTheDocument()
  })

  it('mounts a comment-panel "jump to range" target even when it is far down the transcript', () => {
    renderLongViewer()
    act(() => {
      useSelectionStore.getState().reveal('t-1', 'long-80')
    })
    expect(screen.getByText('w80.')).toBeInTheDocument()
  })
})
