import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it } from 'vitest'
import type { Editor } from '@tiptap/core'
import { server } from '../test/server'
import { AuthProvider } from '../auth/AuthProvider'
import { VideoWorkspace } from './VideoWorkspace'
import { paragraphWords } from '../features/transcriptEditor/narrowSave'

const VIDEO_ID = '00000000-0000-0000-0000-0000000000v1'
const PROJECT_ID = '00000000-0000-0000-0000-0000000000p1'
const TRANSCRIPT_ID = '00000000-0000-0000-0000-0000000000t1'
const SPEAKER_ID = '00000000-0000-0000-0000-0000000000s1'
const API = 'http://localhost:8000'

interface FakeToken {
  id: string
  segment_id: string
  original_text: string
  edited_text: string | null
  text: string
  start_time: number
  end_time: number
  is_highlighted: boolean
  timing_source: string
}
interface FakeSegment {
  id: string
  speaker_id: string | null
  starts_paragraph: boolean
  tokens: FakeToken[]
}

/** A tiny stateful stand-in for the backend's transcript endpoints. */
function fakeBackend(words: string[], options: { replaceDelayMs?: number } = {}) {
  let n = 0
  const id = (p: string) => `${p}-${++n}`
  const seg: FakeSegment = {
    id: id('seg'),
    speaker_id: SPEAKER_ID,
    starts_paragraph: false,
    tokens: [],
  }
  seg.tokens = words.map((w, i) => ({
    id: id('tok'),
    segment_id: seg.id,
    original_text: w,
    edited_text: null,
    text: w,
    start_time: i,
    end_time: i + 1,
    is_highlighted: false,
    timing_source: 'transcribed',
  }))
  const segments: FakeSegment[] = [seg]
  const errors: string[] = []
  let highlightRequests = 0
  const replaceBodies: { start_token_id: string; end_token_id: string; text: string }[] = []
  const flat = () => segments.flatMap((s) => s.tokens)
  const transcript = () => ({
    id: TRANSCRIPT_ID,
    video_id: VIDEO_ID,
    language: 'en',
    type: 'original',
    created_at: '2026-01-01T00:00:00Z',
    segments: structuredClone(segments),
  })
  const summary = (s: FakeSegment) => ({
    id: s.id,
    speaker_id: s.speaker_id,
    starts_paragraph: s.starts_paragraph,
  })
  server.use(
    http.get(`${API}/transcripts/${TRANSCRIPT_ID}`, () => HttpResponse.json(transcript())),
    http.post(`${API}/tokens/replace`, async ({ request }) => {
      const body = (await request.json()) as {
        start_token_id: string
        end_token_id: string
        text: string
      }
      replaceBodies.push(body)
      if (options.replaceDelayMs) await new Promise((r) => setTimeout(r, options.replaceDelayMs))
      const all = flat()
      const a = all.findIndex((t) => t.id === body.start_token_id)
      const b = all.findIndex((t) => t.id === body.end_token_id)
      if (a < 0 || b < a) {
        errors.push(`replace: bad range ${a}..${b}`)
        return HttpResponse.json({ message: 'bad range' }, { status: 400 })
      }
      const old = all.slice(a, b + 1)
      const out: FakeToken[] = body.text
        .split(/\s+/)
        .filter(Boolean)
        .map((w, i) => {
          const o = old[i]
          if (o && o.text === w) return o
          const anchor = o ?? old[old.length - 1]
          return {
            id: id('tok'),
            segment_id: anchor.segment_id,
            original_text: w,
            edited_text: null,
            text: w,
            start_time: anchor.start_time,
            end_time: anchor.end_time,
            is_highlighted: false,
            timing_source: 'estimated',
          }
        })
      const removed = new Set(old.map((t) => t.id))
      for (const s of segments) {
        const firstOld = s.tokens.findIndex((t) => removed.has(t.id))
        const mine = out.filter((t) => t.segment_id === s.id)
        if (firstOld < 0 && mine.length === 0) continue
        const kept = s.tokens.filter((t) => !removed.has(t.id))
        const at = firstOld < 0 ? kept.length : firstOld
        s.tokens = [...kept.slice(0, at), ...mine, ...kept.slice(at)]
      }
      return HttpResponse.json(out)
    }),
    http.post(`${API}/segments/:segmentId/split`, async ({ params, request }) => {
      const body = (await request.json()) as { token_id: string; starts_paragraph: boolean }
      const i = segments.findIndex((s) => s.id === params.segmentId)
      const s = segments[i]
      const at = s?.tokens.findIndex((t) => t.id === body.token_id) ?? -1
      if (!s || at <= 0) {
        errors.push('split: bad token')
        return HttpResponse.json({ message: 'bad split' }, { status: 400 })
      }
      const tail: FakeSegment = {
        id: id('seg'),
        speaker_id: s.speaker_id,
        starts_paragraph: body.starts_paragraph,
        tokens: s.tokens.slice(at).map((t) => ({ ...t, segment_id: '' })),
      }
      tail.tokens.forEach((t) => (t.segment_id = tail.id))
      s.tokens = s.tokens.slice(0, at)
      segments.splice(i + 1, 0, tail)
      return HttpResponse.json([summary(s), summary(tail)])
    }),
    http.patch(`${API}/segments/:segmentId`, async ({ params, request }) => {
      const body = (await request.json()) as Partial<FakeSegment>
      const s = segments.find((x) => x.id === params.segmentId)
      if (!s) {
        errors.push('segment: missing')
        return HttpResponse.json({ message: 'missing' }, { status: 404 })
      }
      if ('speaker_id' in body) s.speaker_id = body.speaker_id ?? null
      if ('starts_paragraph' in body) s.starts_paragraph = Boolean(body.starts_paragraph)
      return HttpResponse.json(summary(s))
    }),
    http.post(`${API}/tokens/highlight`, async ({ request }) => {
      const body = (await request.json()) as {
        start_token_id: string
        end_token_id: string
        is_highlighted: boolean
      }
      const all = flat()
      const a = all.findIndex((t) => t.id === body.start_token_id)
      const b = all.findIndex((t) => t.id === body.end_token_id)
      if (a < 0 || b < a) {
        errors.push(`highlight: bad range ${a}..${b}`)
        return HttpResponse.json({ message: 'bad range' }, { status: 400 })
      }
      const range = all.slice(a, b + 1)
      range.forEach((t) => (t.is_highlighted = body.is_highlighted))
      highlightRequests++
      return HttpResponse.json(range)
    }),
  )
  return { segments, errors, replaceBodies, highlightRequests: () => highlightRequests }
}

function baseHandlers() {
  const speakers: {
    id: string
    video_id: string
    provider_identifier: string | null
    name: string | null
    color: null
  }[] = [
    {
      id: SPEAKER_ID,
      video_id: VIDEO_ID,
      provider_identifier: 'spk_0',
      name: 'Jordan',
      color: null,
    },
  ]
  server.use(
    http.get(`${API}/videos/${VIDEO_ID}`, () =>
      HttpResponse.json({
        id: VIDEO_ID,
        folder_id: 'f1',
        project_id: PROJECT_ID,
        name: 'Interview A',
        folder_path: [],
        original_filename: 'a.mp4',
        duration: 12.5,
        frame_rate: 25,
        width: 1920,
        height: 1080,
        assets: [],
        jobs: [],
      }),
    ),
    http.get(`${API}/projects/${PROJECT_ID}`, () =>
      HttpResponse.json({
        id: PROJECT_ID,
        name: 'P',
        description: null,
        archived_at: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        my_role: 'editor',
      }),
    ),
    http.get(`${API}/videos/${VIDEO_ID}/media-token`, () =>
      HttpResponse.json({ token: 't', expires_in: 3600 }),
    ),
    http.get(`${API}/videos/${VIDEO_ID}/waveform`, () =>
      HttpResponse.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }),
    ),
    http.get(`${API}/videos/${VIDEO_ID}/transcripts`, () =>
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
    http.get(`${API}/videos/${VIDEO_ID}/speakers`, () => HttpResponse.json(speakers)),
    http.post(`${API}/videos/${VIDEO_ID}/speakers`, async ({ request }) => {
      const body = (await request.json()) as { name: string }
      const speaker = {
        id: `00000000-0000-0000-0000-00000000000${speakers.length + 1}`,
        video_id: VIDEO_ID,
        provider_identifier: null,
        name: body.name,
        color: null,
      }
      speakers.push(speaker)
      return HttpResponse.json(speaker, { status: 201 })
    }),
    http.get(`${API}/transcripts/${TRANSCRIPT_ID}/comments`, () => HttpResponse.json([])),
  )
  return { speakers }
}

function renderWorkspace() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter([{ path: '/videos/:videoId', element: <VideoWorkspace /> }], {
    initialEntries: [`/videos/${VIDEO_ID}`],
  })
  return render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  )
}

async function editorRoot() {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>('[contenteditable="true"]')
    expect(el).not.toBeNull()
    return el as HTMLElement & { editor: Editor }
  })
}

function posOf(editor: Editor, word: string) {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText) return
    const i = node.text!.indexOf(word)
    if (i >= 0) found = pos + i
  })
  return found
}

afterEach(() => server.events.removeAllListeners())

describe('editing around paragraph breaks against a stateful server', () => {
  it('types, breaks a paragraph, types in the new paragraph, highlights across', async () => {
    baseHandlers()
    const fake = fakeBackend('uno dos tres cuatro cinco seis siete ocho'.split(' '))
    renderWorkspace()
    const root = await editorRoot()
    const editor = root.editor

    // Type into the paragraph first (unsaved when Enter comes).
    editor.commands.insertContentAt(posOf(editor, 'dos') + 3, ' extra')
    // Enter before "cinco".
    editor.commands.setTextSelection(posOf(editor, 'cinco'))
    fireEvent.keyDown(root, { key: 'Enter' })
    await waitFor(() => expect(editor.state.doc.childCount).toBe(2), { timeout: 4000 })
    await waitFor(() => expect(screen.getByTestId('save-status')).toHaveTextContent('Saved'))

    // Type at the start and end of the new paragraph and in the old one.
    editor.commands.insertContentAt(posOf(editor, 'cinco'), 'nuevo ')
    editor.commands.insertContentAt(posOf(editor, 'ocho') + 4, ' final')
    editor.commands.insertContentAt(posOf(editor, 'uno') + 3, ' antes')
    await new Promise((r) => setTimeout(r, 1500))
    await waitFor(() => expect(screen.getByTestId('save-status')).toHaveTextContent('Saved'), {
      timeout: 4000,
    })
    expect(fake.errors).toEqual([])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Second Enter inside the new paragraph, then type again.
    editor.commands.setTextSelection(posOf(editor, 'siete'))
    fireEvent.keyDown(root, { key: 'Enter' })
    await waitFor(() => expect(editor.state.doc.childCount).toBe(3), { timeout: 4000 })
    editor.commands.insertContentAt(posOf(editor, 'siete') + 5, ' mas')
    await new Promise((r) => setTimeout(r, 1500))
    await waitFor(() => expect(screen.getByTestId('save-status')).toHaveTextContent('Saved'), {
      timeout: 4000,
    })
    expect(fake.errors).toEqual([])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // Highlight across both breaks.
    editor.commands.setTextSelection({ from: posOf(editor, 'tres'), to: posOf(editor, 'mas') + 3 })
    await userEvent.click(await screen.findByRole('button', { name: 'Highlight' }))
    await waitFor(() => expect(fake.highlightRequests()).toBe(1))
    expect(fake.errors).toEqual([])
    // One request for the whole selection, and the server has every word.
    expect(
      fake.segments
        .flatMap((s) => s.tokens)
        .filter((t) => t.is_highlighted)
        .map((t) => t.text),
    ).toEqual(['tres', 'cuatro', 'nuevo', 'cinco', 'seis', 'siete', 'mas'])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    const serverText = () => fake.segments.flatMap((s) => s.tokens.map((t) => t.text)).join(' ')
    const editorText = () => {
      const parts: string[] = []
      editor.state.doc.forEach((p) => parts.push(p.textContent))
      return parts.join(' ').split(/\s+/).filter(Boolean).join(' ')
    }
    expect(serverText()).toBe(editorText())

    // Credit the middle paragraph to "Unknown speaker", then keep typing.
    editor.commands.setTextSelection({
      from: posOf(editor, 'nuevo'),
      to: posOf(editor, 'seis') + 4,
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Change speaker…' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Unknown speaker' }))
    await waitFor(() => expect(screen.getByTestId('save-status')).toHaveTextContent('Saved'), {
      timeout: 4000,
    })
    editor.commands.insertContentAt(posOf(editor, 'seis') + 4, ' otra')
    editor.commands.insertContentAt(posOf(editor, 'mas') + 3, ' y')
    await new Promise((r) => setTimeout(r, 1500))
    await waitFor(() => expect(screen.getByTestId('save-status')).toHaveTextContent('Saved'), {
      timeout: 4000,
    })
    expect(fake.errors).toEqual([])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(serverText()).toBe(editorText())
  }, 30000)

  it('adds a speaker the detection missed and credits the selection to them', async () => {
    const { speakers } = baseHandlers()
    const fake = fakeBackend('uno dos tres cuatro cinco seis'.split(' '))
    renderWorkspace()
    const editor = (await editorRoot()).editor

    editor.commands.setTextSelection({
      from: posOf(editor, 'cuatro'),
      to: posOf(editor, 'seis') + 4,
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Change speaker…' }))
    await userEvent.click(await screen.findByRole('button', { name: 'New speaker…' }))
    await userEvent.type(await screen.findByPlaceholderText('Name'), 'Maria{Enter}')

    await waitFor(() => expect(editor.state.doc.childCount).toBe(2), { timeout: 4000 })
    const maria = speakers.find((s) => s.name === 'Maria')
    expect(maria).toBeDefined()
    // The server credits the words to her...
    expect(fake.segments.map((s) => [s.speaker_id, s.tokens.map((t) => t.text).join(' ')])).toEqual(
      [
        [SPEAKER_ID, 'uno dos tres'],
        [maria!.id, 'cuatro cinco seis'],
      ],
    )
    expect(editor.state.doc.child(1).attrs.speakerId).toBe(maria!.id)
    // ...and she is in the speaker bar, where she can be renamed.
    expect(await screen.findByRole('button', { name: 'Maria' })).toHaveAttribute(
      'title',
      'Rename speaker',
    )
    expect(fake.errors).toEqual([])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('saves only the changed words of a long single-speaker paragraph', async () => {
    baseHandlers()
    const words = Array.from({ length: 2000 }, (_, i) => `w${i}`)
    const fake = fakeBackend(words, { replaceDelayMs: 300 })
    renderWorkspace()
    const editor = (await editorRoot()).editor
    expect(editor.state.doc.childCount).toBe(1)

    const replaceWord = (word: string, by: string) => {
      let from = -1
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === word) from = pos
      })
      expect(from).toBeGreaterThan(0)
      editor.commands.insertContentAt({ from, to: from + word.length }, by)
    }
    const serverText = () => fake.segments.flatMap((s) => s.tokens.map((t) => t.text)).join(' ')
    const editorText = () => editor.state.doc.textContent.split(/\s+/).filter(Boolean).join(' ')
    // Saved, and nothing left to save: "Saved" alone also shows in the gap
    // before a debounced save fires.
    const settled = () =>
      waitFor(
        () => {
          expect(screen.getByTestId('save-status')).toHaveTextContent('Saved')
          const node = editor.state.doc.child(0)
          expect(node.attrs.savedText === editorText()).toBe(true)
        },
        { timeout: 10000 },
      )

    replaceWord('w1000', 'cambio')
    await settled()
    expect(fake.replaceBodies).toHaveLength(1)
    expect(fake.replaceBodies[0].text).toBe('w999 cambio w1001')

    // A second edit far away while a save is in flight, then one right next
    // to the in-flight stretch (its marks can't be matched up afterwards, so
    // the paragraph is saved whole once, then narrow again).
    replaceWord('w500', 'otro')
    await new Promise((r) => setTimeout(r, 1100))
    replaceWord('w1500', 'lejos')
    replaceWord('w501', 'junto')
    await settled()
    replaceWord('w1700', 'final')
    await settled()

    // New words typed right after a word, and at the paragraph's very end:
    // the typed text falls under that word's mark, so the save steps past it
    // to the next intact word instead of sending the whole paragraph.
    const endOf = (word: string) => {
      let at = -1
      editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text === word) at = pos + word.length
      })
      return at
    }
    const before = fake.replaceBodies.length
    editor.commands.insertContentAt(endOf('w1200'), ' nuevo')
    await settled()
    editor.commands.insertContentAt(endOf('w1999'), ' fin')
    await settled()
    expect(fake.replaceBodies.slice(before).map((b) => b.text)).toEqual([
      'w1199 w1200 nuevo w1201',
      'w1998 w1999 fin',
    ])

    // Typed over a stretch whose save is in flight, then typed back: the
    // text matches the server again, but the stretch's marks are stale, so
    // one more save (of the whole paragraph) still has to re-mark it.
    replaceWord('w300', 'x')
    await new Promise((r) => setTimeout(r, 1100))
    replaceWord('w301', 'y')
    // Back only after x's response landed (and flagged the stale marks).
    await new Promise((r) => setTimeout(r, 500))
    replaceWord('y', 'w301')
    const beforeUndo = fake.replaceBodies.length
    await settled()
    await waitFor(() => expect(fake.replaceBodies.length).toBe(beforeUndo + 1), {
      timeout: 5000,
    })
    await settled()

    expect(fake.errors).toEqual([])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(serverText() === editorText()).toBe(true)
    // Every word carries exactly its own token again.
    expect(paragraphWords(editor.state.doc.child(0)).filter((w) => !w.tokenId)).toEqual([])
    // Whole-paragraph saves only for the two stale-mark cases above.
    const sizes = fake.replaceBodies.map((b) => b.text.split(' ').length)
    expect(sizes.filter((n) => n > 10)).toHaveLength(2)
  }, 60000)
})
