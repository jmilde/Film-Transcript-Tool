# Transcript Model Specification

**Project:** Film Transcript Tool
---

# 1. Purpose

This document defines how transcripts are represented, edited, synchronized, and stored.

The transcript model is the foundation for:

- video synchronization
- transcript editing
- comments
- selection
- exports
- future search features

---

# 2. Core Concepts

A transcript consists of:

```
Transcript

	|
	|
	v

Segments

	|
	|
	v

Tokens
```

Each level has a different responsibility.

---

# 3. Transcript

A transcript represents the spoken content of one video in one language.

A video may contain multiple transcripts.

Examples:

```
Interview_01

	English original transcript

	German translation

	French translation
```

Each transcript is edited independently.

---

# 4. Segment

A segment represents a block of speech by one speaker.

Initially one segment is one provider utterance. Deepgram splits utterances at
short pauses (well under a second), so segments are phrase-sized — often only
a few words — and are not paragraphs.

Segments are primarily used for:

- speaker attribution
- export formatting (one SRT subtitle block per segment)
- paragraph breaks (below)

Segments are not the smallest editable unit — text is only ever edited on
tokens. Users can change a segment's *structure*, though (§8.6, §8.7).

A segment contains multiple tokens.

## Paragraphs

A paragraph is a display unit, not stored as its own row. In the transcript
viewer a new paragraph starts:

- at a speaker change
- at a segment whose `starts_paragraph` flag is set — a user-inserted break
- where the viewer's automatic time-based chunking breaks a long run

Inserting a paragraph break before a word sets `starts_paragraph` on the
segment that starts with that word, splitting a segment there first (§8.6)
if the word is in the middle of one. Removing a user-inserted break clears the
flag; the segments themselves stay as they are. Automatic breaks cannot be
removed.

Example:

```
Segment

Speaker:
John

Tokens:

I
think
this
is
important
```

---

# 5. Token

A token is the smallest editable transcript unit.

Initially:

```
1 Deepgram word = 1 token
```

Example:

Deepgram output:

```
I      00:00.00 - 00:00.20
think  00:00.20 - 00:00.60
so     00:00.60 - 00:00.80
```

becomes:

```
Token 1

text:
I

start:
0.00

end:
0.20


Token 2

text:
think

start:
0.20

end:
0.60
```

---

# 6. Token Data

Every token MUST contain:

```
original_text

edited_text

start_time

end_time

is_deleted
```

---

# 7. Display Text

The visible transcript text is determined by:

```
edited_text

if edited_text exists

otherwise

original_text
```

Example:

```
original_text:

their


edited_text:

there
```

Displayed:

```
there
```

---

# 8. Editing Rules

Text editing follows four token operations (§8.1–8.4), plus replacing a whole range of words at once (§8.8), which is built from them; a transcript's paragraph structure is edited by splitting and merging segments (§8.6, §8.7).

---

# 8.1 Replace Token Text

Most common operation.

Example:

Before:

```
their
```

After:

```
there
```

The token remains unchanged.

Only:

```
edited_text
```

is updated.

Timing remains unchanged.

---

# 8.2 Delete Token

Example:

Before:

```
Well I think...
```

User deletes:

```
Well
```

The token is marked:

```
is_deleted = true
```

The token is not physically removed.

Deleted tokens:

- do not appear in the transcript
- do not participate in playback
- remain available for history/debugging

---

# 8.3 Merge Tokens

Used when multiple tokens become one.

Tokens MUST belong to the same segment to be merged.

Merging tokens across segments is not supported, since a segment boundary represents a speaker change or a structural break.

The new token belongs to the same segment as the original tokens.

Example:

Before:

```
do

not
```

User edits:

```
don't
```

Process:

1. Original tokens are marked deleted.
2. A new token is created.

New token:

```
text:

don't


start:

start of first token


end:

end of last token
```

Example:

```
do

0.20 - 0.40


not

0.40 - 0.60
```

becomes:

```
don't

0.20 - 0.60
```

---

# 8.4 Split Token

Used when one token becomes multiple tokens.

Example:

Before:

```
don't
```

After:

```
do

not
```

Process:

1. Original token is marked deleted.
2. New tokens are created.

If exact timing is unavailable, timestamps are interpolated, and the new
tokens' timing is marked `estimated`.

Example:

Original:

```
don't

0.20 - 0.60
```

New:

```
do

0.20 - 0.40


not

0.40 - 0.60
```

The new tokens belong to the same segment as the original token.

---

# 8.5 Concurrent Edits

Version 1 treats editing as single-writer: there is no real-time
collaborative editing and no version-conflict detection between clients.
Every write (replace/delete/merge/split) locks its target row(s) for the
duration of the write, so two overlapping requests against the same token
(e.g. a double-click firing twice) serialize rather than corrupt it, but
neither is rejected — whichever commits last simply wins, and
`updated_by`/`updated_at` reflect that final write.

---

# 8.6 Split Segment

Used to insert a paragraph break in the middle of a segment (the new segment
gets `starts_paragraph`), or to change the speaker part-way through a segment
(split, then reassign the speaker of the new segment).

The user picks the token that starts the new segment. That token and every
token after it (soft-deleted ones included) move to a new segment placed
directly after the original. The new segment inherits the speaker, and
starts a paragraph only if the split was made for a paragraph break.

Both sides MUST keep at least one non-deleted token.

No token is created, deleted, or changes id — only its segment changes — so
comments and document clip blocks, which anchor by token id, are unaffected,
and transcript order (§9) stays the same.

---

# 8.7 Merge Segments

Used to tidy segment structure. Removing a paragraph break does not merge
segments (it clears `starts_paragraph`), so subtitle blocks stay intact.

Only two adjacent segments of the same transcript can be merged. The second
segment's tokens are appended to the first, keeping their order, and the
now-empty second segment is removed. The merged segment keeps the first
segment's id, speaker and `starts_paragraph` flag.

As with a split, tokens keep their ids, so anchors are unaffected.

Segments hold no user-authored text, so a removed segment is not kept for
history (unlike deleted tokens), and segment rows record only
`created_at`/`updated_at`, not `created_by`/`updated_by`.

Search embeddings are stored per segment; they are rebuilt automatically
shortly after a split or merge, like after any other edit.

---

# 8.8 Replace a Range

Used when the user selects several words — possibly across segments — and
types the corrected text. This is how phrases are edited in one go instead of
word by word.

The old words and the new words are compared, and only what changed is
touched:

- Unchanged words keep their token, timing, and any comments or clips
  anchored to them.
- A run of changed words with the same number of words is edited in place:
  each token gets the new text as `edited_text` (§8.1), timing unchanged.
  Typing a word back to its original text clears the edit.
- A run with a different number of words is replaced: the old tokens are
  soft-deleted and new tokens are created.
- Inserted words that replace nothing become new tokens. Removed words are
  soft-deleted (§8.2).

New tokens belong to the segment of the first word they replace (or of the
word they follow). Replacing a range with empty text deletes it. A range
whose words are all deleted already (a paragraph the user emptied) takes the
new words in their place, so an emptied paragraph can be typed into again.

## Timing of typed words

New tokens have `estimated` timing (`docs/400_database.md`). After every
replace, each run of consecutive estimated tokens in the range is estimated
again as a whole, so text typed over several saves is timed as one run:

1. The run's window lies between the words around it: the end of the
   previous visible word and the start of the next, which may be in another
   paragraph. Words outside the range are never moved. If the neighbours
   overlap (crosstalk), the window is empty and the run has zero length.
2. If deleted words with non-estimated timing lie inside the window, the run
   is placed where they were spoken: from the first one's start to the last
   one's end, extended up to a typical speaking pace (about 15 characters a
   second) if the new words need longer, but never past the window.
3. Otherwise the run takes the time a typical speaker would need, capped by
   the window: right before the next word if it was typed at the start of
   the range in front of its words, otherwise right after the previous word.

Within its span, each word gets a share proportional to its length.

---

# 8.9 Set Timing by Hand

Used when an estimated time is off: the user plays or scrubs to where a word
starts (or ends) and sets that edge to the playhead.

- The given edge is set; setting only one edge moves the word and keeps its
  duration. A word cannot end before it starts.
- The word's timing becomes `manual` and is never re-estimated.
- The runs of estimated words directly before and after it are re-estimated
  against the new time (§8.8, "Timing of typed words"), so words typed
  before it end where it starts and words after it follow it. Fixing one
  word per sentence is usually enough.

Words with `source` or `manual` timing next to it are not moved.

---

# 9. Token Ordering

Tokens have an ordering within a transcript.

The order is determined by:

1. Segment position
2. Token position

Token order MUST remain stable after edits.

---

# 10. Playback Synchronization

During playback:

1. Current video time is received.
2. The application finds the active token.
3. The active token is highlighted.
4. Optional auto-follow scrolls the transcript.

A token is active when:

```
start_time <= current_time <= end_time
```

---

# 11. Transcript Selection

Users can select a range of tokens.

A selection contains:

```
start_token

end_token
```

The application derives:

```
start_time

end_time
```

from the selected tokens.

Selections are temporary.

They are not stored unless converted into:

- comments
- exports
- clip blocks in a document (see `docs/1100_document_builder.md`) —
  anchored to whichever transcript (original or translation) was on
  screen when selected, unlike chat citations, which always resolve to
  the original transcript (§13; chat resolves via chunk-level time
  overlap, not token identity, so there's no equivalent way to force a
  clip block onto the original)

---

# 12. Comments

Comments attach to token ranges.

A comment stores:

```
start_token

end_token
```

rather than only timestamps.

Reason:

Tokens remain connected to transcript content.

The application calculates displayed timecodes dynamically.

---

# 13. Translation Model

Translations are separate transcripts.

Example:

```
Video

	Transcript EN

	Transcript DE

	Transcript FR
```

Each transcript has its own:

- segments
- tokens
- edits

The relationship between translations and original tokens is not required for version 1.

A translation is built segment by segment from the original's current text,
so it has the same segments and speakers. User paragraph breaks
(`starts_paragraph`) are copied too; a break on a segment that produces no
translated words moves to the next segment. After that the two are
independent — later edits or breaks in either one don't affect the other.

---

# 14. Speaker Association

Speakers belong to the video.

Segments reference speakers.

Tokens inherit their speaker through their segment.

Example:

```
Video

Speaker:
John


Transcript

Segment

Speaker:
John

Tokens:
Hello
there
```

---

# 15. Export Behavior

Exports always use:

- non-deleted tokens
- displayed token text
- stored timestamps

The export system does not use original_text if edited_text exists.

---

# 16. Future Extensions

The model should allow:

- transcript versioning
- AI annotations
- topic extraction
- editor integration
