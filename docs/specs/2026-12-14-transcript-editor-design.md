# Transcript Editor (free typing) — Spike Results and Design

**Status:** Spike, phase 1 of 2. Not user-facing: the editor is only reachable
in development, via `?editor=spike` on a video page or the synthetic trial page
`/dev/editor-spike`.

**Question:** Can the transcript be edited like a normal text document — click
anywhere and type — while keeping the structured model underneath (tokens with
ids and timing, segments, comments and clips anchored by token id)?

**Answer so far:** Yes. Typing performance and the save model hold up. What
remains is paragraph structure (Enter / joining paragraphs) and porting the
viewer's overlays (selection popup, comments, search) onto the editor.

---

## 1. Model

The editor is TipTap (ProseMirror), already a dependency for documents.

```
doc
  transcriptParagraph+   attrs: key, speakerId, firstTokenId, lastTokenId, savedText
    text                 each word carries a `token` mark { id, start, end };
                         the spaces between words are unmarked
```

- **Paragraphs** are the data's own boundaries only: a speaker change or a
  segment with `starts_paragraph`. Unlike the read-only viewer there is no
  automatic time-based chunking, so every visible break is a real one.
- **Speaker labels** are non-editable widgets (decorations) above each
  paragraph that changes speaker.
- The **token mark** is inclusive, so typing inside or at the end of a word
  stays under that word's mark. It only needs to be approximately right
  (for playback highlighting and double-click-to-play); the server decides
  the real token structure on save.

## 2. Saving: one range-replace per dirty paragraph

Keystrokes are not translated into token operations. Instead, about 1s after
typing stops, every paragraph whose text differs from what the server last
confirmed (`savedText`) is sent as one `POST /tokens/replace`, bounded by the
paragraph's first and last token ids (`docs/500_transcript_model.md` §8.8). The
server diffs old and new words, so edits, splits, merges, insertions and
deletions inside a paragraph all go through that one call, and unchanged words
keep their tokens, timing and anchors.

The editor is the optimistic state. When a response arrives:

- If the paragraph still has the text that was sent, each word's token mark is
  re-applied from the returned tokens. Only marks change — never text — so the
  selection and cursor don't move.
- If the user kept typing meanwhile, only the bounding ids and `savedText` are
  updated, and another save is scheduled.
- There is at most one request in flight per paragraph, and the bounding ids
  always come from the latest response. This is what keeps edits at a
  paragraph's edges working after its first or last word was deleted (the old
  bounding token is soft-deleted, so its id would otherwise go stale).

## 3. Measurements

Chrome, development build, Apple Silicon, driven by Playwright.
Synthetic transcripts: a word every 0.4s, a segment every 6 words, a user
paragraph break every ~80 words, a speaker change every ~300 words.

| | Editor 1k words | Editor 10k words | Current viewer 10k words |
|---|---|---|---|
| Time to first word on screen | 0.4–0.5 s | 0.3–0.7 s | 0.2 s |
| Word elements in the DOM | 1,000 | 10,000 | ~600 (virtualized) |
| Worst frame, 10 s of playback at 4 Hz | 18 ms | 18 ms | 18 ms |
| Frames over 50 ms during playback | 0 | 0 | 0 |
| Keystroke latency, median / p95 | — | 32 / 48 ms | n/a |
| Same, plain `<textarea>` (harness baseline) | — | 32 / 40 ms | — |

Keystroke latency is the browser's Event Timing duration (input to next
paint), which is rounded to frame boundaries and includes Playwright's
input dispatch — hence the textarea baseline. At 10,000 words the editor adds
about one frame at p95 and nothing at the median.

Playback highlighting stays cheap because the words are indexed once per
document change and the current word is found by binary search per tick.

**Not virtualized:** the editor renders every word (ProseMirror can't
virtualize). 10,000 words is about 90 minutes of speech and was fine; much
longer transcripts are untested.

## 4. Sync check against the real backend

On "Reflexionsübung II" (565 words), with the transcript backed up and
restored byte-identical afterwards:

| Check | Result |
|---|---|
| Insert a word mid-paragraph; the cursor doesn't move when the save lands | pass |
| Text typed while a save is in flight is kept and saved next | pass |
| Delete a paragraph's first word, then type at its start (stale-id case) | pass |
| Reload shows exactly what the editor showed | pass |

Two bugs surfaced and were fixed: the editor was created read-only while the
project role was still loading, and React's development double-mount left the
save loop pointing at a destroyed editor instance.

## 5. Not done yet (phase 2)

- **Paragraph structure.** Enter, and joining paragraphs (Backspace at a
  paragraph's start, Delete at its end, or a selection spanning paragraphs),
  are blocked. Plan: Enter → split the segment at the cursor's token with
  `starts_paragraph`; joining two paragraphs of the same speaker → clear the
  flag; joining across speakers → ask, or credit the second paragraph's words
  to the first speaker.
- **Overlays.** Selection popup (play, comment, copy, highlight, add to
  document, change speaker), comment underlines, search matches, auto-follow
  scrolling, and the speaker picker per paragraph.
- **Undo.** Local undo works within the editor, but undoing after a save
  sends the restored text as another replace, which works only as long as
  the words still diff back cleanly.
- **Translations side by side.** The second pane would stay on the viewer
  until the editor has feature parity.

## 6. Open questions

1. **Refetch size.** A full transcript response is about 2.5 MB at 10,000
   words (0.34 MB if gzipped), and the API doesn't compress. The editor no
   longer needs to refetch after its own saves, but the current viewer does
   after every edit. Adding gzip compression to the API is a cheap win
   either way.
2. **Concurrent editors.** Saving is last-write-wins per paragraph (see
   `docs/500` §8.5). Two people editing the same paragraph would overwrite
   each other's text. A version check on range-replace would turn that into
   a visible conflict.
3. **Swap or keep both.** Keep the read-only viewer for viewers (role
   `viewer`) and translations, and use the editor only for editors? Or one
   component for everything once the overlays are ported?
