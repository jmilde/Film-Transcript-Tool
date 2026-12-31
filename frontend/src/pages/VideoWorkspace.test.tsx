import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '../test/server'
import type { Editor } from '@tiptap/core'
import { AuthProvider } from '../auth/AuthProvider'
import { useSelectionStore } from '../store/selection'
import { useSearchOverlayStore } from '../store/searchOverlay'
import { VideoWorkspace } from './VideoWorkspace'
import type { PendingSearchNav } from '../features/search/types'

function ChatRouteStub() {
  const location = useLocation()
  return <div>chat page: {location.pathname}</div>
}

const VIDEO_ID = '00000000-0000-0000-0000-0000000000v1'
const PROJECT_ID = '00000000-0000-0000-0000-0000000000p1'
const TRANSCRIPT_ID = '00000000-0000-0000-0000-0000000000t1'
const TRANSLATION_ID = '00000000-0000-0000-0000-0000000000t2'
const SPEAKER_ID = '00000000-0000-0000-0000-0000000000s1'

beforeEach(() => {
  useSelectionStore.getState().clear()
  useSearchOverlayStore.setState({ isOpen: false, query: '' })
})

afterEach(() => {
  vi.restoreAllMocks()
  server.events.removeAllListeners()
})

function renderWorkspace(pendingSearch?: PendingSearchNav) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter(
    [
      { path: '/videos/:videoId', element: <VideoWorkspace /> },
      { path: '/projects/:projectId/chat/:conversationId', element: <ChatRouteStub /> },
    ],
    {
      initialEntries: [{ pathname: `/videos/${VIDEO_ID}`, state: pendingSearch ?? null }],
    },
  )
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  )
}

function handlers(myRole: 'owner' | 'editor' | 'viewer' = 'editor') {
  server.use(
    http.get(`http://localhost:8000/videos/${VIDEO_ID}`, () =>
      HttpResponse.json({
        id: VIDEO_ID,
        folder_id: '00000000-0000-0000-0000-0000000000f1',
        project_id: PROJECT_ID,
        name: 'Interview A',
        folder_path: ['Season 1'],
        original_filename: 'a.mp4',
        duration: 12.5,
        frame_rate: 25,
        width: 1920,
        height: 1080,
        assets: [],
        jobs: [],
      }),
    ),
    http.get(`http://localhost:8000/projects/${PROJECT_ID}`, () =>
      HttpResponse.json({
        id: PROJECT_ID,
        name: 'P',
        description: null,
        archived_at: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        my_role: myRole,
      }),
    ),
    http.get(`http://localhost:8000/videos/${VIDEO_ID}/media-token`, () =>
      HttpResponse.json({ token: 'signed.123.sig', expires_in: 3600 }),
    ),
    // No waveform generated yet.
    http.get(`http://localhost:8000/videos/${VIDEO_ID}/waveform`, () =>
      HttpResponse.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }),
    ),
    http.get(`http://localhost:8000/videos/${VIDEO_ID}/transcripts`, () =>
      HttpResponse.json([
        {
          id: TRANSCRIPT_ID,
          video_id: VIDEO_ID,
          language: 'en',
          type: 'original',
          created_at: '2026-01-01T00:00:00Z',
        },
      ]),
    ),
    http.get(`http://localhost:8000/videos/${VIDEO_ID}/speakers`, () =>
      HttpResponse.json([
        {
          id: SPEAKER_ID,
          video_id: VIDEO_ID,
          provider_identifier: 'spk_0',
          name: 'Jordan',
          color: null,
        },
      ]),
    ),
    http.get(`http://localhost:8000/transcripts/${TRANSCRIPT_ID}`, () =>
      HttpResponse.json({
        id: TRANSCRIPT_ID,
        video_id: VIDEO_ID,
        language: 'en',
        type: 'original',
        created_at: '2026-01-01T00:00:00Z',
        segments: [
          {
            id: '00000000-0000-0000-0000-0000000000g1',
            speaker_id: SPEAKER_ID,
            tokens: [
              {
                id: '00000000-0000-0000-0000-0000000000k1',
                segment_id: '00000000-0000-0000-0000-0000000000g1',
                original_text: 'Hello',
                edited_text: null,
                text: 'Hello',
                start_time: 0,
                end_time: 1,
              },
              {
                id: '00000000-0000-0000-0000-0000000000k2',
                segment_id: '00000000-0000-0000-0000-0000000000g1',
                original_text: 'world',
                edited_text: null,
                text: 'world',
                start_time: 1,
                end_time: 2,
                // Typed by a user, so its timing is only a guess.
                timing_source: 'estimated',
              },
            ],
          },
        ],
      }),
    ),
    http.get(`http://localhost:8000/transcripts/${TRANSCRIPT_ID}/comments`, () =>
      HttpResponse.json([]),
    ),
  )
}

function translationHandlers() {
  server.use(
    http.get(`http://localhost:8000/videos/${VIDEO_ID}/transcripts`, () =>
      HttpResponse.json([
        {
          id: TRANSCRIPT_ID,
          video_id: VIDEO_ID,
          language: 'en',
          type: 'original',
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: TRANSLATION_ID,
          video_id: VIDEO_ID,
          language: 'es',
          type: 'translation',
          created_at: '2026-01-01T00:00:00Z',
        },
      ]),
    ),
    http.get(`http://localhost:8000/transcripts/${TRANSLATION_ID}`, () =>
      HttpResponse.json({
        id: TRANSLATION_ID,
        video_id: VIDEO_ID,
        language: 'es',
        type: 'translation',
        created_at: '2026-01-01T00:00:00Z',
        segments: [
          {
            id: '00000000-0000-0000-0000-0000000000g1',
            speaker_id: SPEAKER_ID,
            tokens: [
              {
                id: '00000000-0000-0000-0000-0000000000k3',
                segment_id: '00000000-0000-0000-0000-0000000000g1',
                original_text: 'Hola',
                edited_text: null,
                text: 'Hola',
                start_time: 0,
                end_time: 1,
              },
            ],
          },
        ],
      }),
    ),
    http.get(`http://localhost:8000/transcripts/${TRANSLATION_ID}/comments`, () =>
      HttpResponse.json([]),
    ),
  )
}

/** Whether a word is drawn highlighted (inside or wrapping a highlight band). */
function isHighlighted(el: Element | null) {
  return Boolean(el?.closest('[data-highlight]') ?? el?.querySelector('[data-highlight]'))
}

async function editorRoot() {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>('[contenteditable="true"]')
    expect(el).not.toBeNull()
    return el as HTMLElement & { editor: Editor }
  })
}

describe('VideoWorkspace', () => {
  it('shows the video title and streams the proxy with a media token', async () => {
    handlers()
    const { container } = renderWorkspace()

    expect(await screen.findByRole('heading', { name: 'Interview A' })).toBeInTheDocument()

    await waitFor(() => {
      const src = container.querySelector('video')?.getAttribute('src')
      expect(src).toContain(`/videos/${VIDEO_ID}/proxy?token=signed.123.sig`)
    })

    expect((await screen.findAllByText('Jordan')).length).toBeGreaterThan(0)
    expect(await screen.findByText('Hello', { exact: false })).toBeInTheDocument()
  })

  it('saves text typed into the transcript as a range replace', async () => {
    handlers()
    let body: unknown
    server.use(
      http.post('http://localhost:8000/tokens/replace', async ({ request }) => {
        body = await request.json()
        return HttpResponse.json([])
      }),
    )
    renderWorkspace()

    const editor = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[contenteditable="true"]')
      expect(el).not.toBeNull()
      return el as HTMLElement
    })
    // jsdom has no real text input for contenteditable, so insert through the
    // TipTap editor TipTap attaches to its root element (real typing is
    // covered by the Playwright checks in the editor design note).
    const tiptap = (editor as HTMLElement & { editor: Editor }).editor
    tiptap.commands.insertContentAt(tiptap.state.doc.content.size - 1, ' again')

    // Saved ~1s after typing stops, as one replace over the paragraph.
    await waitFor(
      () =>
        expect(body).toEqual({
          start_token_id: '00000000-0000-0000-0000-0000000000k1',
          end_token_id: '00000000-0000-0000-0000-0000000000k2',
          text: expect.stringContaining('again'),
        }),
      { timeout: 3000 },
    )
  })

  it('highlights the matched token for a pending transcript search result', async () => {
    handlers()
    const tokenId = '00000000-0000-0000-0000-0000000000k2'
    renderWorkspace({
      kind: 'transcript',
      id: tokenId,
      transcriptId: TRANSCRIPT_ID,
      startTime: 1,
      origin: 'search',
    })

    await screen.findByText('Hello', { exact: false })

    await waitFor(() => {
      expect(useSelectionStore.getState().range).toEqual({
        transcriptId: TRANSCRIPT_ID,
        anchorTokenId: tokenId,
        focusTokenId: tokenId,
      })
    })
  })

  it('highlights the full range for a pending nav that carries an endTokenId', async () => {
    handlers()
    const startTokenId = '00000000-0000-0000-0000-0000000000k1'
    const endTokenId = '00000000-0000-0000-0000-0000000000k2'
    renderWorkspace({
      kind: 'transcript',
      id: startTokenId,
      transcriptId: TRANSCRIPT_ID,
      startTime: 0,
      endTokenId,
      origin: 'chat',
      returnTo: `/projects/${PROJECT_ID}/chat`,
    })

    await screen.findByRole('heading', { name: 'Interview A' })

    await waitFor(() => {
      expect(useSelectionStore.getState().range).toEqual({
        transcriptId: TRANSCRIPT_ID,
        anchorTokenId: startTokenId,
        focusTokenId: endTokenId,
      })
    })
  })

  it('resolves a pending comment search result against the loaded comment range', async () => {
    handlers()
    server.use(
      http.get(`http://localhost:8000/transcripts/${TRANSCRIPT_ID}/comments`, () =>
        HttpResponse.json([
          {
            id: 'comment-1',
            created_by: 'user-a',
            text: 'Check this',
            resolved: false,
            anchor: {
              kind: 'transcript',
              transcript_id: TRANSCRIPT_ID,
              start_token_id: '00000000-0000-0000-0000-0000000000k1',
              end_token_id: '00000000-0000-0000-0000-0000000000k2',
              in_time: 0,
              out_time: 2,
            },
            created_at: '2026-01-01T00:00:00Z',
            replies: [],
          },
        ]),
      ),
    )
    renderWorkspace({
      kind: 'comment',
      id: 'comment-1',
      transcriptId: TRANSCRIPT_ID,
      startTime: 0,
      origin: 'search',
    })

    await screen.findByText('Hello')

    await waitFor(() => {
      expect(useSelectionStore.getState().range).toEqual({
        transcriptId: TRANSCRIPT_ID,
        anchorTokenId: '00000000-0000-0000-0000-0000000000k1',
        focusTokenId: '00000000-0000-0000-0000-0000000000k2',
      })
    })
  })

  it('shows "Back to search" and reopens the search overlay when arriving via a search hit', async () => {
    handlers()
    renderWorkspace({
      kind: 'transcript',
      id: '00000000-0000-0000-0000-0000000000k2',
      transcriptId: TRANSCRIPT_ID,
      startTime: 1,
      origin: 'search',
    })

    const button = await screen.findByRole('button', { name: 'Back to search' })
    await userEvent.click(button)
    expect(useSearchOverlayStore.getState().isOpen).toBe(true)
  })

  it('shows "Back to chat" and navigates to the conversation when arriving via a citation', async () => {
    handlers()
    const returnTo = `/projects/${PROJECT_ID}/chat/c-1`
    renderWorkspace({
      kind: 'transcript',
      id: '00000000-0000-0000-0000-0000000000k2',
      transcriptId: TRANSCRIPT_ID,
      startTime: 1,
      origin: 'chat',
      returnTo,
    })

    const button = await screen.findByRole('button', { name: 'Back to chat' })
    await userEvent.click(button)
    await waitFor(() => expect(screen.getByText(`chat page: ${returnTo}`)).toBeInTheDocument())
  })

  it('does not show a return-to-origin affordance on a normal visit', async () => {
    handlers()
    renderWorkspace()

    await screen.findByRole('heading', { name: 'Interview A' })
    expect(screen.queryByRole('button', { name: 'Back to search' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Back to chat' })).not.toBeInTheDocument()
  })

  it('shows the loading state, not "no transcript", while the transcript list is still loading', async () => {
    handlers()
    let releaseTranscripts: () => void = () => {}
    const transcriptsGate = new Promise<void>((resolve) => (releaseTranscripts = resolve))
    server.use(
      http.get(`http://localhost:8000/videos/${VIDEO_ID}/transcripts`, async () => {
        await transcriptsGate
        return HttpResponse.json([
          {
            id: TRANSCRIPT_ID,
            video_id: VIDEO_ID,
            language: 'en',
            type: 'original',
            created_at: '2026-01-01T00:00:00Z',
          },
        ])
      }),
    )
    renderWorkspace()

    await screen.findByRole('heading', { name: 'Interview A' })
    expect(screen.getByRole('status', { name: 'Loading transcript' })).toBeInTheDocument()
    expect(screen.queryByText('No transcript available yet.')).not.toBeInTheDocument()

    releaseTranscripts()
    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'Loading transcript' })).not.toBeInTheDocument(),
    )
    expect(screen.queryByText('No transcript available yet.')).not.toBeInTheDocument()
  })

  it('shows a dual-pane original/translation view once a translation is selected', async () => {
    handlers()
    translationHandlers()
    renderWorkspace()

    await screen.findByText('Hello', { exact: false })
    await userEvent.click(screen.getByRole('button', { name: /Translations/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Spanish' }))

    expect(await screen.findByText('Hola', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('Original')).toBeInTheDocument()
    expect(screen.getByText('Translation (es)')).toBeInTheDocument()
    // Both panes are editors: a translation is edited independently.
    await waitFor(() =>
      expect(document.querySelectorAll('[contenteditable="true"]')).toHaveLength(2),
    )
    // The original pane is still there alongside the translation.
    expect(screen.getByText('Hello', { exact: false })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Close translation' }))
    expect(screen.queryByText('Translation (es)')).not.toBeInTheDocument()
  })

  it('keeps a highlight after the original editor remounts, from the patched cache', async () => {
    handlers()
    translationHandlers()
    // The server's copy of the first word's highlight flag.
    let highlighted = false
    let transcriptGets = 0
    server.use(
      http.post('http://localhost:8000/tokens/highlight', async ({ request }) => {
        const body = (await request.json()) as { start_token_id: string; is_highlighted: boolean }
        highlighted = body.is_highlighted
        return HttpResponse.json([
          {
            id: body.start_token_id,
            segment_id: '00000000-0000-0000-0000-0000000000g1',
            original_text: 'Hello',
            edited_text: null,
            text: 'Hello',
            start_time: 0,
            end_time: 1,
            is_highlighted: highlighted,
          },
        ])
      }),
      http.get(`http://localhost:8000/transcripts/${TRANSCRIPT_ID}`, () => {
        transcriptGets++
        return HttpResponse.json({
          id: TRANSCRIPT_ID,
          video_id: VIDEO_ID,
          language: 'en',
          type: 'original',
          created_at: '2026-01-01T00:00:00Z',
          segments: [
            {
              id: '00000000-0000-0000-0000-0000000000g1',
              speaker_id: SPEAKER_ID,
              tokens: [
                {
                  id: '00000000-0000-0000-0000-0000000000k1',
                  segment_id: '00000000-0000-0000-0000-0000000000g1',
                  original_text: 'Hello',
                  edited_text: null,
                  text: 'Hello',
                  start_time: 0,
                  end_time: 1,
                  // Always the first load's state: only patching the cache
                  // can make the remounted editor show the highlight.
                  is_highlighted: false,
                },
              ],
            },
          ],
        })
      }),
    )
    renderWorkspace()

    const root = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[contenteditable="true"]')
      expect(el).not.toBeNull()
      return el as HTMLElement & { editor: Editor }
    })
    const tiptap = root.editor
    tiptap.commands.setTextSelection({ from: 1, to: 6 })
    await userEvent.click(await screen.findByRole('button', { name: 'Highlight' }))
    await waitFor(() => expect(highlighted).toBe(true))
    const word = '[data-token-id="00000000-0000-0000-0000-0000000000k1"]'
    await waitFor(() => expect(isHighlighted(document.querySelector(word))).toBe(true))

    // Opening a translation moves the original pane, remounting its editor
    // from the query cache — which must not still hold the unhighlighted word.
    await userEvent.click(screen.getByRole('button', { name: /Translations/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Spanish' }))
    await waitFor(() =>
      expect(document.querySelectorAll('[contenteditable="true"]')).toHaveLength(2),
    )
    expect(isHighlighted(document.querySelector(word))).toBe(true)
    // From the patched cache, not a refetch.
    expect(transcriptGets).toBe(1)
  })

  it('keeps the text when a save fails and retries it automatically', async () => {
    handlers()
    let attempts = 0
    server.use(
      http.post('http://localhost:8000/tokens/replace', () => {
        attempts++
        return attempts === 1
          ? HttpResponse.json({ message: 'boom' }, { status: 500 })
          : HttpResponse.json([])
      }),
    )
    renderWorkspace()
    const { editor } = await editorRoot()
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' again')

    const alert = await screen.findByRole('alert', {}, { timeout: 3000 })
    expect(alert).toHaveTextContent('retry automatically')
    expect(screen.getByTestId('save-status')).toHaveTextContent('Not saved, retrying…')
    expect(editor.state.doc.textContent).toContain('again')

    // No click: the first automatic retry (after ~1s) succeeds.
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument(), {
      timeout: 3000,
    })
    expect(attempts).toBe(2)
    expect(screen.getByTestId('save-status')).toHaveTextContent('Saved')
  })

  it('retries a failed save at once on "Retry now"', async () => {
    handlers()
    let fail = true
    server.use(
      http.post('http://localhost:8000/tokens/replace', () =>
        fail ? HttpResponse.json({ message: 'boom' }, { status: 500 }) : HttpResponse.json([]),
      ),
    )
    renderWorkspace()
    const { editor } = await editorRoot()
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' again')
    await screen.findByRole('alert', {}, { timeout: 3000 })

    fail = false
    await userEvent.click(screen.getByRole('button', { name: 'Retry now' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByTestId('save-status')).toHaveTextContent('Saved')
  })

  it('stops retrying a save the server keeps failing, but keeps the text', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      handlers()
      let attempts = 0
      server.use(
        http.post('http://localhost:8000/tokens/replace', () => {
          attempts++
          return HttpResponse.json({ message: 'boom' }, { status: 500 })
        }),
      )
      renderWorkspace()
      const { editor } = await editorRoot()
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' again')
      await screen.findByRole('alert', {}, { timeout: 3000 })

      // The first save plus six automatic retries (1s, 2s … 30s apart).
      await vi.advanceTimersByTimeAsync(70_000)
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('keeps failing'))
      expect(attempts).toBe(7)
      expect(screen.getByTestId('save-status')).toHaveTextContent('Not saved')
      expect(editor.state.doc.textContent).toContain('again')

      // No more automatic attempts, but the button still tries again.
      await vi.advanceTimersByTimeAsync(120_000)
      expect(attempts).toBe(7)
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(attempts).toBe(8))
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps retrying a save while the network is down', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      handlers()
      let attempts = 0
      server.use(
        http.post('http://localhost:8000/tokens/replace', () => {
          attempts++
          return HttpResponse.error()
        }),
      )
      renderWorkspace()
      const { editor } = await editorRoot()
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' again')
      await screen.findByRole('alert', {}, { timeout: 3000 })

      await vi.advanceTimersByTimeAsync(130_000)
      expect(attempts).toBeGreaterThan(7)
      expect(screen.getByRole('alert')).toHaveTextContent('retry automatically')
    } finally {
      vi.useRealTimers()
    }
  })

  it('offers a reload, not a retry, when the server rejects an edit', async () => {
    handlers()
    server.use(
      http.post('http://localhost:8000/tokens/replace', () =>
        HttpResponse.json({ message: 'bad range' }, { status: 422 }),
      ),
    )
    renderWorkspace()
    const { editor } = await editorRoot()
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' again')

    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent(
      'Reload the transcript',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Reload transcript' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(editor.state.doc.textContent).not.toContain('again')
  })

  it('reloads the transcript from the server when a paragraph split fails', async () => {
    handlers()
    let transcriptGets = 0
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'GET' && request.url.endsWith(`/transcripts/${TRANSCRIPT_ID}`))
        transcriptGets++
    })
    server.use(
      http.post('http://localhost:8000/segments/:segmentId/split', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )
    renderWorkspace()
    const root = await editorRoot()
    // Cursor before "world", then Enter.
    root.editor.commands.setTextSelection(7)
    fireEvent.keyDown(root, { key: 'Enter' })

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'the transcript was reloaded from the server',
    )
    expect(transcriptGets).toBe(2)
    expect(root.editor.state.doc.childCount).toBe(1)
  })

  it('reverts a highlight the server refuses and says so', async () => {
    handlers()
    server.use(
      http.post('http://localhost:8000/tokens/highlight', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )
    renderWorkspace()
    const { editor } = await editorRoot()
    editor.commands.setTextSelection({ from: 1, to: 6 })
    await userEvent.click(await screen.findByRole('button', { name: 'Highlight' }))

    expect(await screen.findByRole('alert')).toHaveTextContent("highlight couldn't be saved")
    expect(
      isHighlighted(
        document.querySelector('[data-token-id="00000000-0000-0000-0000-0000000000k1"]'),
      ),
    ).toBe(false)
  })

  it('marks words whose timing is only estimated', async () => {
    handlers()
    renderWorkspace()
    await editorRoot()

    const word = (id: string) => document.querySelector(`[data-token-id="${id}"]`)
    expect(word('00000000-0000-0000-0000-0000000000k2')).toHaveAttribute('data-estimated')
    expect(word('00000000-0000-0000-0000-0000000000k1')).not.toHaveAttribute('data-estimated')
  })

  describe('setting a word’s timing from the playhead', () => {
    const WORLD = '00000000-0000-0000-0000-0000000000k2'
    let body: unknown
    beforeEach(() => {
      body = undefined
      handlers()
      server.use(
        http.patch('http://localhost:8000/tokens/:tokenId/timing', async ({ params, request }) => {
          body = await request.json()
          return HttpResponse.json([
            {
              id: params.tokenId,
              segment_id: '00000000-0000-0000-0000-0000000000g1',
              original_text: 'world',
              edited_text: null,
              text: 'world',
              start_time: 12.5,
              end_time: 13,
              timing_source: 'manual',
              is_highlighted: false,
            },
          ])
        }),
      )
    })

    /** Puts the (jsdom) video's playhead at `seconds`. */
    async function playheadAt(seconds: number) {
      const video = await waitFor(() => {
        const el = document.querySelector('video')
        expect(el).not.toBeNull()
        return el as HTMLVideoElement
      })
      Object.defineProperty(video, 'currentTime', { configurable: true, value: seconds })
    }

    it('sets the start of the word at the cursor on Alt+I', async () => {
      renderWorkspace()
      const root = await editorRoot()
      const { editor } = root
      await playheadAt(12.5)
      editor.commands.setTextSelection(9) // inside "world"

      fireEvent.keyDown(root, { key: 'ˆ', code: 'KeyI', altKey: true })

      await waitFor(() => expect(body).toEqual({ start_time: 12.5 }))
      await waitFor(() =>
        expect(document.querySelector(`[data-token-id="${WORLD}"]`)).not.toHaveAttribute(
          'data-estimated',
        ),
      )
    })

    it('sets the end of the selection’s last word from the toolbar', async () => {
      renderWorkspace()
      const { editor } = await editorRoot()
      await playheadAt(13)
      editor.commands.setTextSelection({ from: 1, to: 12 })

      await userEvent.click(await screen.findByRole('button', { name: /End at playhead/ }))

      await waitFor(() => expect(body).toEqual({ end_time: 13 }))
    })
  })

  it('clears a failed save once the text is undone, unblocking structural edits', async () => {
    handlers()
    server.use(
      http.post('http://localhost:8000/tokens/replace', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )
    renderWorkspace()
    const { editor } = await editorRoot()
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' again')
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toBeInTheDocument()

    editor.commands.undo()
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument(), {
      timeout: 3000,
    })
    expect(screen.getByTestId('save-status')).toHaveTextContent('Saved')
  })

  it('locks editing and asks for a page reload when the server cannot be reached', async () => {
    handlers()
    server.use(
      http.post('http://localhost:8000/segments/:segmentId/split', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )
    renderWorkspace()
    const root = await editorRoot()
    // Every later transcript fetch fails.
    server.use(
      http.get(`http://localhost:8000/transcripts/${TRANSCRIPT_ID}`, () =>
        HttpResponse.json({ message: 'down' }, { status: 503 }),
      ),
    )
    root.editor.commands.setTextSelection(7)
    fireEvent.keyDown(root, { key: 'Enter' })

    expect(await screen.findByRole('alert')).toHaveTextContent('Reload the page')
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(root.editor.isEditable).toBe(false)
  })

  it('restores each word’s own highlight when a highlight is refused', async () => {
    handlers()
    server.use(
      http.get(`http://localhost:8000/transcripts/${TRANSCRIPT_ID}`, () =>
        HttpResponse.json({
          id: TRANSCRIPT_ID,
          video_id: VIDEO_ID,
          language: 'en',
          type: 'original',
          created_at: '2026-01-01T00:00:00Z',
          segments: [
            {
              id: '00000000-0000-0000-0000-0000000000g1',
              speaker_id: SPEAKER_ID,
              starts_paragraph: false,
              tokens: [
                {
                  id: '00000000-0000-0000-0000-0000000000k1',
                  segment_id: '00000000-0000-0000-0000-0000000000g1',
                  original_text: 'Hello',
                  edited_text: null,
                  text: 'Hello',
                  start_time: 0,
                  end_time: 1,
                  is_highlighted: true,
                },
                {
                  id: '00000000-0000-0000-0000-0000000000k2',
                  segment_id: '00000000-0000-0000-0000-0000000000g1',
                  original_text: 'world',
                  edited_text: null,
                  text: 'world',
                  start_time: 1,
                  end_time: 2,
                  is_highlighted: false,
                },
              ],
            },
          ],
        }),
      ),
      http.post('http://localhost:8000/tokens/highlight', () =>
        HttpResponse.json({ message: 'boom' }, { status: 500 }),
      ),
    )
    renderWorkspace()
    const { editor } = await editorRoot()
    // "Hello" is highlighted, "world" isn't: the button highlights both.
    editor.commands.setTextSelection({ from: 1, to: 12 })
    await userEvent.click(await screen.findByRole('button', { name: 'Highlight' }))

    expect(await screen.findByRole('alert')).toHaveTextContent("highlight couldn't be saved")
    const word = (id: string) => document.querySelector(`[data-token-id="${id}"]`)
    expect(isHighlighted(word('00000000-0000-0000-0000-0000000000k1'))).toBe(true)
    expect(isHighlighted(word('00000000-0000-0000-0000-0000000000k2'))).toBe(false)
  })

  it('shows an error state if the video fails to load', async () => {
    server.use(
      http.get(`http://localhost:8000/videos/${VIDEO_ID}`, () =>
        HttpResponse.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }),
      ),
    )
    renderWorkspace()

    expect(await screen.findByText('Could not load this video.')).toBeInTheDocument()
  })

  it('toggles play/pause on Space, but not while typing in the transcript', async () => {
    handlers()
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {})
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    try {
      renderWorkspace()
      // The shortcut lives in VideoPlayer, mounted once the media token loads.
      await screen.findByRole('button', { name: 'Play' })

      fireEvent.keyDown(document, { code: 'Space' })
      expect(play).toHaveBeenCalledTimes(1)

      // The transcript is a text editor: Space there types a space.
      const editor = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[contenteditable="true"]')
        expect(el).not.toBeNull()
        return el as HTMLElement
      })
      fireEvent.keyDown(editor, { code: 'Space' })
      expect(play).toHaveBeenCalledTimes(1)
      expect(pause).not.toHaveBeenCalled()
    } finally {
      play.mockRestore()
      pause.mockRestore()
    }
  })

  it('does not allow editing the transcript for a viewer-role project member', async () => {
    handlers('viewer')
    renderWorkspace()

    const worldToken = await screen.findByText('world', { exact: false })
    fireEvent.mouseDown(worldToken)
    fireEvent.mouseUp(document)

    // Give the deferred click action a chance to fire — a viewer's click
    // should only seek, never open an edit box.
    await new Promise((r) => setTimeout(r, 300))
    expect(screen.queryByDisplayValue('world')).not.toBeInTheDocument()
  })
})
