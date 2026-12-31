# Transcript Editor (free typing) — Spike Results and Design

**Status:** Shipped: the video page uses the editor for the original
transcript and for a side-by-side translation. The synthetic performance trial page
`/dev/editor-spike` is still available in development.

**Question:** Can the transcript be edited like a normal text document — click
anywhere and type — while keeping the structured model underneath (tokens with
ids and timing, segments, comments and clips anchored by token id)?

**Answer:** Yes. Typing performance and the save model hold up (phase 1), and
paragraph structure plus the viewer's overlays work in the editor (phase 2).
What's left is polish and a decision on replacing the viewer (§7).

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
confirmed (`savedText`) is sent as one `POST /tokens/replace`
(`docs/500_transcript_model.md` §8.8). The server diffs old and new words, so
edits, splits, merges, insertions and deletions inside a paragraph all go
through that one call, and unchanged words keep their tokens, timing and
anchors.

The call covers only the paragraph's changed words (`narrowSave.ts`), because
a paragraph can be a whole single-speaker transcript of thousands of words:

- The range is the changed stretch (the words after the common start and
  before the common end of the current text and `savedText`) plus one
  unchanged anchor word on each side, whose token ids bound the replace.
- Estimated (typed) words next to the change are taken in until a word with
  real timing, so the server re-estimates a typed run as a whole.
- An anchor must be a word that exactly one token mark covers. Typing right
  after a word spills its (inclusive) mark onto the new text, so that word
  can't anchor; the range steps past it to the next intact word. It is
  unchanged text, so the server keeps its token, and the response's marks
  repair the spill.
- At the paragraph's start or end the range uses the paragraph's own first or
  last token id — never a word of the neighbouring paragraph, which could
  belong to another speaker.
- If the paragraph's marks may be stale (below), the whole paragraph is sent,
  bounded by its first and last token ids — even if its text matches
  `savedText` again.

The editor is the optimistic state. When a response arrives:

- The sent stretch's words get the returned tokens' marks, wherever that
  stretch is now (shifted, if the user typed before it meanwhile). Only marks
  change — never text — so the selection and cursor don't move.
- If the user typed inside the stretch meanwhile, its words can't be matched
  to the returned tokens; the paragraph's next save then sends the whole
  paragraph, which needs no anchors. Every saved word ends up with its mark.
- `savedText` becomes the paragraph's text as sent; if it changed since,
  another save is scheduled.
- There is at most one request in flight per paragraph. The bounding ids come
  from the latest response that reached the paragraph's edge. This is what
  keeps edits at a paragraph's edges working after its first or last word was
  deleted (the old bounding token is soft-deleted, so its id would otherwise
  go stale).

## 2a. Structure: through the server, then reload

Paragraph and speaker changes are not expressed by editing the document
directly. Each one:

1. saves any pending text (and waits for it), so token ids are current;
2. calls the segment endpoints;
3. mirrors the change locally, without refetching: split where the server
   split (re-tagging the moved words' segment), set speakers and break
   flags, then *normalize* — join every paragraph that continues its
   predecessor's speaker without a user break. That is the same rule a fresh
   load builds paragraphs with (each paragraph records whether it starts with
   a user break), so the local result matches what the server would show.
   Only if a local mirror can't apply does the editor rebuild from a fresh
   `GET /transcripts/{id}`.

Local structural edits stay out of undo history (undoing one locally would
diverge from the server), but typing before them remains undoable. A full
rebuild starts a fresh editor state, which clears undo history.

| Action | Server call |
|---|---|
| **Enter** | The word under/after the cursor starts a new paragraph: set `starts_paragraph` on its segment if it already starts one, else split the segment there with the flag. |
| **Backspace** at a paragraph's start / **Delete** at its end | Same speaker: clear the second paragraph's `starts_paragraph`. Different speakers: credit the second paragraph's segments to the first speaker. |
| **Speaker picker** on a block's label | Reassign every segment in that speaker block. |
| **Change speaker…** on a selection | Split at the selection's edges and reassign just that range. |

Any other edit that would add or remove a paragraph (deleting a selection
across paragraphs, pasting several lines) is rejected; pasted line breaks
become spaces.

## 2c. Keeping the transcript cache current, and failed writes

The editor builds its document from the cached transcript (`['transcript',
id]`) only when it mounts. Moving between the single- and dual-pane layouts,
or leaving the video and coming back, remounts it. So every write the server
confirms is folded into that cache from its own response, with no refetch
(`useTranscriptWrites`, `transcriptCache.ts`):

- a text save replaces the paragraph's token range with the returned tokens;
- a highlight swaps in the returned token;
- a split moves the tokens from the split word on into the new segment, and
  a segment update copies its speaker and paragraph flag.

If the cache doesn't contain what a write refers to, that write falls back to
a refetch. Tests rebuild the patched cache as a document and compare it with
the editor's local mirror after each operation.

The document is the optimistic layer: typing, and highlights (which are
reverted word by word if refused), show at once. The cache follows only what
the server confirmed, because new words have no token ids until it answers.

A failed write shows a banner above the transcript:

- **Text save fails** (network, server or session error): the text stays,
  and the save retries automatically after 1s, 2s, 4s… (capped at 30s), and
  at once when the browser comes back online. **Retry now** skips the wait.
  The banner disappears by itself once the save goes through. When the
  server rejects the edit itself (another 4xx), there is no retry:
  **Reload transcript** rebuilds from the server and drops the unsaved text.
  Actions that need saved token ids stop until the save succeeds.
- **Structural change fails:** it may have half-applied (a range speaker
  change is several requests), and text was saved first. So the document is
  rebuilt from the server, and the banner says so.
- **Rebuild fails too:** editing locks and the banner offers a page reload.

## 2b. Overlays

- **Highlights** are drawn as one band per run of consecutive highlighted
  words in a paragraph, spaces included (a decoration, not a class on each
  word's mark).

- **Selection popup** (TipTap `BubbleMenu`, same `SelectionToolbar` as the
  viewer): play selection, copy, highlight, comment, add to document, change
  speaker. Actions that anchor to token ids save pending text first.
- **Comment underlines** (open/resolved colours), click-to-select a comment,
  and the comments panel's "jump to range" selects and scrolls to it.
- **Find in transcript** with match count and next/previous.
- **Auto-follow** keeps the playing word in view while the editor isn't
  focused.
- **Speaker labels** are pickers for editors, plain text for viewers.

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
| Keystroke latency, median / p95 (phase 1) | — | 32 / 48 ms | n/a |
| Keystroke latency, median / p95 (phase 2) | — | 40 / 56 ms | n/a |
| Same, during 4 Hz playback (phase 2) | — | 48 / 56 ms | n/a |
| Plain `<textarea>` (harness baseline) | — | 32 / 40 ms | — |

Keystroke latency is the browser's Event Timing duration (input to next
paint), which is rounded to frame boundaries and includes Playwright's
input dispatch — hence the textarea baseline. At 10,000 words the phase-2
editor adds about one frame (8–16 ms) over a plain textarea.

What keeps it there: playback highlighting finds the current word by binary
search per tick; typing only shifts the indexed word positions and maps the
existing comment/search decorations (a full re-index happens only when the
server sends new token data); and the component doesn't re-render on every
transaction. A first phase-2 version that re-indexed on every keystroke was
measurably slower (64 / 72 ms during playback).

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

Phase 2, same setup, 21 more checks, all passing: Enter splits at the cursor
word and keeps its id; Backspace joins it back; typing then pressing Enter
immediately saves the text before splitting; the popup's highlight, comment
and change-speaker actions work and persist across a reload; find shows and
steps through matches; the block speaker picker reassigns a block; and
Backspace across a speaker change credits the joined words to the first
speaker.

Bugs found by these runs and fixed: the editor was created read-only while the
project role was still loading; React's development double-mount left the
save loop pointing at a destroyed editor instance (saves silently never
happened while showing "Saved"); and after a structural change the editor
lost focus, so the next keystroke went nowhere.

## 5. Known gaps

Fixed since phase 2:

- **Enter and same-speaker joins no longer reload.** At 10,000 words, Enter
  takes about 250 ms end to end including a simulated 150 ms server call,
  instead of a 0.3–0.7 s rebuild plus a 2.5 MB fetch.
- **Undo is safe across structural changes** (see §2a).
- **Pending text is saved when leaving**: navigating away within the
  debounce saves from the last known document, and closing or reloading the
  tab with unsaved text asks first.
- **The API now gzips JSON** (`docs/700_backend_api.md` §2), so the
  remaining full rebuilds and the viewer's refetches download ~0.34 MB
  instead of ~2.5 MB at 10,000 words.

- **No rebuilds for structural edits anymore**: cross-speaker joins, the
  block speaker picker and range speaker changes are mirrored locally too
  (§2a). Live check: after each, the editor matched a fresh load exactly,
  with no transcript refetch.

Still open:

Also added when switching the video page over: display-only timecodes at each
paragraph start plus visual breaks inside long paragraphs (the viewer's
~30 s / sentence-end rule, not stored or editable); hovering a comment
previews its range; the selection is mirrored into the shared selection store
(search/chat navigation and the comments panel's jump-to-range select text in
the editor); a viewer's click seeks; ⌘/Ctrl+S saves immediately.

## 6. Open questions

1. **Refetch size** — resolved: the API gzips JSON (about 0.34 MB for a
   10,000-word transcript).
2. **Concurrent editors.** Saving is last-write-wins per paragraph (see
   `docs/500` §8.5). Two people editing the same paragraph would overwrite
   each other's text. A version check on range-replace would turn that into
   a visible conflict.
3. **Swap or keep both.** Keep the read-only viewer for viewers (role
   `viewer`) and translations, and use the editor only for editors? Or one
   component for everything once the overlays are ported?

## 7. Recommendation

Done: the editor replaced the read-only viewer for original transcripts and
translations (the viewer now only renders loading/empty states). Next
candidates: local transforms for the remaining full rebuilds (cross-speaker
joins, speaker changes), and retiring the viewer's editing code.
