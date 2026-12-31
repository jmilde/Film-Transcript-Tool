---
name: qa
description: End-to-end QA of the running doculog app in a real browser — transcript editing (typing, Enter/join, speakers), highlighting, comments, Add to Document, the document panel, and translations — checking that every change survives a remount and a page reload. Use when asked to QA, smoke-test, or regression-test the app or the transcript editor, or after changing the editor, comments, highlights, or documents.
---

# QA: drive the app like a user, then prove it persisted

jsdom tests (`npm run test`) cannot catch real-browser bugs: native selection, focus moving to toolbar buttons, layout changes that remount the editor, or a stale query cache. This skill covers those. Each check is: **do it → see it → wait for "Saved" → remount or reload → see it again.** A change that disappears on remount or reload is a failure, even if it looked right at first.

## 0. Setup (ask, don't guess)

1. **Browser tools.** Use whichever browser driver this session has: Playwright MCP (`mcp__playwright__*`), Claude in Chrome (load the `claude-in-chrome` skill first), or the built-in browser. If none is available, stop and tell the user. Don't install one or add an auth bypass.
2. **App running.** Check that something is listening on 5173 (web) and 8000 (API), e.g. `lsof -iTCP:5173 -sTCP:LISTEN`. If not, ask the user to run `make run`. Don't start it yourself unless asked, and stop only what you started.
3. **Which data.** `backend/.env` may point at hosted Supabase, i.e. real project data. Ask the user for a **scratch video** (URL `/videos/{id}`) that you may edit, and its project. Never QA on a video the user hasn't named.
4. **Credentials.** Ask for them at runtime, or have the user sign in themselves in the browser. Never write credentials into a file, memory, or this skill.

Record the scratch video's starting state (a screenshot plus a note of its first few paragraphs) so you can describe what you changed at the end.

## Selectors (from the current code; prefer these over screenshots)

| Thing | How to find it |
|---|---|
| Transcript editor | `[contenteditable="true"]` (`.ProseMirror`); the original is the left pane |
| A word | `span[data-token-id="…"]` |
| Highlighted word | inside a `[data-highlight]` band (one band per run of highlighted words, so the spaces between them are highlighted too; gaps between highlighted words are a bug) |
| Commented range | elements with `[data-comment-id]` |
| Now-playing word | `[data-now-playing]` |
| Save status | `[data-testid="save-status"]`: `Saved` / `Saving…` / `Updating…` / `Not saved, retrying…` / `Not saved` |
| Error banner | `[role="alert"]` above the transcript; its button is `Retry now`, `Try again`, `Reload transcript`, `Reload page` or `Dismiss` |
| Selection toolbar (after selecting words) | buttons labelled `Play selection`, `Copy`, `Highlight` / `Remove highlight`, `Comment`, `Add to Document`, `Change speaker…`, `Clear selection` |
| Comment draft | `Comment:` input, then `Confirm` / `Cancel` |
| Comments panel | `Resolve` / `Reopen`, `Delete comment`, `Reply…` input |
| Speaker picker above a block | `Choose speaker` |
| Transcript find | `Search transcript`, `Find in transcript…`, `Next match` / `Previous match` |
| Translations | header button `Translations` → a language (e.g. `Spanish`) or `+ Add translation`; `Close translation` |
| Document panel | `Open document panel` / `Close document panel` (right edge), `New document`, `Open existing document`, `Document title` |
| Clip in a document | `[data-clip-block]`; hover toolbar `Play clip`, `Remove clip`, `Copy`, `Comment` |
| Document formatting | `Bold`, `Italic`, `Underline`, `Strikethrough`, `Heading 1–3`, `Bullet list`, `Highlight`, `Comment` |

To select words precisely, drag across them, or double-click one word and shift-click another. If the driver can run JS in the page, `document.querySelector('.ProseMirror').editor.commands.setTextSelection({from, to})` is acceptable, but **click toolbar buttons with real clicks**: focus and blur behavior is part of what is under test.

**Remount** = open a translation, then close it. The original editor moves between the single- and dual-pane layouts, so it is rebuilt from the query cache, which each confirmed write patches. **Reload** = a full page reload, which loads from the server. Before either one, wait until save status reads `Saved`. **A remount and a reload must look identical.** If they differ, the cache patching (`frontend/src/features/transcriptEditor/transcriptCache.ts`, `useTranscriptWrites.ts`) is wrong: report it as a failure with both screenshots.

## 1. Checks

Run them in this order. Number each step in your notes and take a screenshot whenever a check fails.

### A. Text editing
1. Click inside a word, type a few characters → status goes `Saving…` → `Saved` within ~2s.
2. Remount → the edit is still there. Reload → still there.
3. Undo (⌘Z) right after typing, wait for `Saved`, reload → the undone text is gone.

### B. Paragraph structure
1. Put the cursor mid-paragraph and press Enter → the paragraph splits, status returns to `Saved`, and the cursor is still in the editor (typing works right away).
2. Backspace at the start of the new paragraph → it joins again.
3. Split again, then remount and reload → the split persists.

### C. Speakers
1. Use `Choose speaker` above a block to pick another speaker → the label changes for the whole block.
2. Select a few words in the middle of a paragraph → `Change speaker…` → pick a speaker. Those words become their own block, and the words around them keep their speaker.
2b. Select words → `Change speaker…` → `New speaker…` → type a name → Enter. The words become a block credited to that name, and the name appears as a chip in the speaker bar; click the chip to rename it.
3. Reload → both changes persist. Revert them afterwards.

### D. Highlight (regression-prone)
1. Select 2–3 words → `Highlight`. Collapse the selection (click elsewhere) → the words have `bg-highlight-subtle`.
2. Reselect them: the button now reads `Remove highlight` and is pressed.
3. **Remount** → still highlighted. **Reload** → still highlighted.
4. Type inside a highlighted word, wait for `Saved`, then reload → the word is still highlighted.
5. Press Enter just before a highlighted word (a split), then remount → still highlighted.
6. `Remove highlight` → the highlight is gone, and stays gone after a reload.

### E. Comments
1. Select words → `Comment` → type text → `Confirm`. The range gets an underline (`[data-comment-id]`) and the comment appears in the comments panel.
2. Hover the range → the comment is previewed in the panel. Click the range → that comment is selected.
3. Reply, then `Resolve` → the underline changes to the resolved style. `Reopen` → it reverts.
4. Edit a word inside the commented range, wait for `Saved`, then reload → the comment is still anchored there.
5. `Delete comment` → it's gone after a reload.

### F. Add to Document (moving a transcript excerpt into a document)
1. Open the document panel. Create a document via `New document` (title it `QA <date>`).
2. Click in the document where the clip should go. The insert point follows the last cursor position and stays visible as a caret-like bar after focus leaves.
3. Select words in the transcript → `Add to Document` → a `[data-clip-block]` with that text appears at the insert point, and the transcript selection clears.
4. Hover the clip → `Play clip` seeks and plays the video at the excerpt.
5. Reload → the clip is still in the document.

### G. Document editing
1. Type text in the document. Apply `Bold`, `Heading 2` and `Bullet list` → each renders.
2. Select document text → `Highlight` → the highlight is visible, and persists after a reload.
3. Select document text → `Comment` → it appears in the document comments, and persists after a reload.
4. `Remove clip` on the clip from F → it is removed and stays removed after a reload.

### H. Translations
1. `Translations` → pick an existing language (or `+ Add translation` if the user agrees; it runs a worker job).
2. In the translation pane, repeat A1, D1 and E1 → each works.
3. Check that the original pane didn't change: an edit to a translation must never touch the original.
4. `Close translation` → the original pane still shows its own highlights and comments.

### I. Playback and find
1. Double-click a word → the video plays from it. `Play selection` plays just that range.
2. With Auto-follow on, play → `[data-now-playing]` advances and scrolls into view.
3. `Search transcript` → type a word → the match count shows, and `Next match` steps through the matches.

### J. Failed writes (needs request blocking)
Only run this if the driver can block or fail requests (Playwright `browser_route` or similar). Otherwise mark it skipped.
1. Make `POST /tokens/replace` fail with a 500, then type → a banner (`role="alert"`) says the edits couldn't be saved and will retry automatically, status reads `Not saved, retrying…`, and the text stays. Stop blocking **without clicking anything** → within ~30s the banner disappears by itself and status reads `Saved`. Repeat, but click `Retry now` → it saves at once. Reload → the text is there. If the 500s continue for about a minute, automatic retries stop: the banner says the server keeps failing, status reads `Not saved`, and `Try again` sends the save once more.
2. Make it fail with a 422 → the banner offers `Reload transcript`. Clicking it restores the server's text, and the banner disappears.
3. Make `POST /segments/*/split` fail, then press Enter mid-paragraph → the banner says the transcript was reloaded from the server, and the paragraph is not split.
4. Make `POST /tokens/highlight` fail, then highlight → the words flash highlighted, then all revert, and a banner explains why. (A selection's highlight is one request, so it never half-applies.)
5. Make `GET /transcripts/*` fail as well as the split, then press Enter → editing locks, and the banner offers `Reload page`.

## 2. Clean up

Revert what you changed on the scratch video: remove highlights and comments, undo splits and speaker changes, and delete the `QA <date>` document. If something can't be reverted, list it.

## 3. Report

Reply with a table: check id, result (pass / FAIL / skipped + why), and for each failure the exact steps, what you expected, what you saw, and a screenshot path. Then list any console errors (read the browser console if the driver allows it) and failed network requests (4xx/5xx). Don't fix anything during a QA run unless the user asks. When a failure points at code, name the likely file (`frontend/src/features/transcriptEditor/TranscriptEditor.tsx`, `frontend/src/pages/VideoWorkspace.tsx`, …).
