# Backend API Specification

**Project:** Film Transcript Tool

**Status:** Draft

**Version:** 0.1

---

# 1. Purpose

This document defines the HTTP API provided by the Film Transcript Tool backend.

The API is responsible for:

- authentication
- authorization
- project management
- media management
- transcript access
- transcript editing
- comments
- documents
- exports
- processing status

---

# 2. API Principles

## REST API

The backend exposes a REST-based API.

Resources are represented as URLs.

Example:

```
/projects/{project_id}

/videos/{video_id}

/transcripts/{transcript_id}
```

---

## Compression

JSON responses of 1 KB or more are gzip-compressed when the client sends
`Accept-Encoding: gzip` (browsers always do). A full transcript is about
2.5 MB of JSON at 10,000 words and about 0.34 MB compressed. Media and file
responses (video streamed with HTTP Range requests, thumbnails, exports) are
never compressed, so seeking keeps working.

## Authentication

All protected endpoints require authentication.

Authentication is provided through Supabase.

The backend validates the authenticated user before performing actions.

---

## Authorization

Every request MUST verify that the user has permission to access the requested resource.

Permissions are evaluated at the project level, via a member's role on that
project's `ProjectMembership`: `owner`, `editor`, or `viewer`.

- `viewer` MAY read: list/get projects, folders, videos, transcripts,
  comments, speakers, exports, and stream media.
- `editor` MAY additionally create/edit/delete content: folders, videos,
  transcript tokens (edit/delete/merge/split), comments (create/reply/
  resolve), exports, translations, and rename speakers.
- `owner` MAY additionally update the project itself and manage membership
  (invite members, change roles, remove members).

A request below the required role receives `403 FORBIDDEN`, same as a
non-member. A project always retains at least one `owner`.

---

# 3. Response Format

Successful responses return JSON.

Errors return:

```
{
	"error": {
		"code": "ERROR_CODE",
		"message": "Human readable message"
	}
}
```

---

# 4. Projects

## Create Project

```
POST /projects
```

Creates a new project.

Request:

```json
{
	"name": "My Documentary",
	"description": "Optional description"
}
```

Response:

```json
{
	"id": "uuid",
	"name": "My Documentary"
}
```

---

## List Projects

```
GET /projects
```

Returns projects available to the user.

---

## Get Project

```
GET /projects/{project_id}
```

Returns project details, including `my_role` — the requesting user's role
(`owner`/`editor`/`viewer`) on this project. `List Projects` and `Create
Project` responses include `my_role` too.

---

## Update Project

```
PATCH /projects/{project_id}
```

Updates project information. Requires `editor` or `owner`.

---

## Project Members

```
GET /projects/{project_id}/members
```

Lists members of a project: `user_id`, `email`, `display_name`, `role`.
Requires `viewer` or above (any member).

```
POST /projects/{project_id}/members
```

Adds an existing user to the project by email, with a given role. Requires
`owner`. The invitee MUST already have signed in at least once (which
provisions their local user record) — inviting an email with no such user
returns `404` telling the inviter the person needs to sign in first. There is
no pending-invite system in this version.

```
PATCH /projects/{project_id}/members/{user_id}
```

Changes a member's role. Requires `owner`. Rejected with `400 LAST_OWNER` if
it would demote the project's last remaining owner.

```
DELETE /projects/{project_id}/members/{user_id}
```

Removes a member. Requires `owner`, **except** a member MAY always remove
themselves (leave the project). Rejected with `400 LAST_OWNER` if it would
remove the project's last remaining owner, including on self-removal.

---

# 5. Folders

## Create Folder

```
POST /projects/{project_id}/folders
```

Request:

```json
{
	"name": "Interviews",
	"parent_folder_id": null
}
```

---

## List Folder Contents

```
GET /folders/{folder_id}
```

Returns:

- child folders
- videos

---

## Update Folder

```
PATCH /folders/{folder_id}
```

Allows:

- rename
- move

---

## Delete Folder

```
DELETE /folders/{folder_id}
```

---

# 6. Videos

## Upload Video

```
POST /folders/{folder_id}/videos
```

Uploads a video.

Supported formats:

- MP4
- MOV

Response:

```json
{
	"video_id": "uuid",
	"processing_job_id": "uuid"
}
```

---

## Get Video

```
GET /videos/{video_id}
```

Returns:

- metadata
- processing status
- available assets

---

## Delete Video

```
DELETE /videos/{video_id}
```

---

## Media Access Token

```
GET /videos/{video_id}/media-token
```

Mints a short-lived signed token authorizing playback of this video's media.
Requires project membership (Bearer auth). Returns `{ "token", "expires_in" }`.
Needed because a browser `<video>`/`<img>` element cannot send an
`Authorization` header, so the stream is authorized by a `?token=` instead.

---

## Stream Proxy

```
GET /videos/{video_id}/proxy?token={media_token}
```

Streams the playback proxy (falling back to the original) as `video/*` with HTTP
Range support (`206 Partial Content`) so seeking works. Authorized by the signed
`token` query parameter rather than a Bearer header.

---

## Waveform

```
GET /videos/{video_id}/waveform
```

Returns the precomputed waveform peaks JSON (`{ version, sample_rate, peaks }`)
for the timeline display. Fetched via the typed client, so it uses normal Bearer
auth. `404` until the waveform has been generated.

---

# 7. Processing Jobs

## Get Job Status

```
GET /jobs/{job_id}
```

Response:

```json
{
	"type": "transcription",
	"status": "running",
	"progress": 75
}
```

---

## Retry Job

```
POST /jobs/{job_id}/retry
```

Retries failed processing.

---

# 8. Speakers

## List Speakers

```
GET /videos/{video_id}/speakers
```

Detected speakers first (by `provider_identifier`), then speakers added by
hand, oldest first.

---

## Create Speaker

```
POST /videos/{video_id}/speakers
```

Adds a speaker by hand — for someone the transcription's speaker detection
missed, so a segment can be credited to them and they can be named like any
detected speaker. The new speaker has no `provider_identifier`. Requires
EDITOR.

Request (`name` optional; a blank name is stored as `null`):

```json
{
	"name": "Maria"
}
```

Response: the created speaker (`201`).

---

## Update Speaker

```
PATCH /speakers/{speaker_id}
```

Request:

```json
{
	"name": "John"
}
```

---

# 9. Transcripts

## List Transcripts

```
GET /videos/{video_id}/transcripts
```

Returns all available languages.

---

## Get Transcript

```
GET /transcripts/{transcript_id}
```

Returns:

- metadata
- segments
- tokens

---

## Create Translation

```
POST /transcripts/{transcript_id}/translate
```

Creates a translated transcript.

Response:

```json
{
	"job_id": "uuid"
}
```

---

## Reindex Transcript

```
POST /transcripts/{transcript_id}/reindex
```

Forces a full re-embed of the transcript for semantic chat search (see
§13 Chat), e.g. after heavy edits — auto-embedding otherwise only runs once
after transcription/translation completes.

Response:

```json
{
	"job_id": "uuid"
}
```

---

## Update Segment

```
PATCH /segments/{segment_id}
```

Partial update: only the fields present in the body change.

- `speaker_id` changes which speaker is credited for a segment — distinct from
  renaming a speaker (`PATCH /speakers/{speaker_id}`, §8), which changes that
  speaker's display name everywhere they're credited instead. It may be `null`
  to clear attribution; a non-null id MUST belong to the segment's own video.
- `starts_paragraph` inserts (`true`) or removes (`false`) a paragraph break
  before this segment (`docs/500_transcript_model.md` §4).

Request:

```json
{
	"speaker_id": "uuid-or-null",
	"starts_paragraph": true
}
```

Response:

```json
{
	"id": "uuid",
	"speaker_id": "uuid-or-null",
	"starts_paragraph": true
}
```

---

## Split Segment

```
POST /segments/{segment_id}/split
```

Starts a new segment at `token_id` (`docs/500_transcript_model.md` §8.6): that
token and everything after it move to a new segment directly after this one,
with the same speaker. `starts_paragraph` (default `false`) makes the new
segment start a paragraph. Token ids are unchanged. Returns both halves,
original first. `400 SEGMENT_SPLIT_INVALID` if the token isn't in this segment or
either side would be left without visible text.

Request:

```json
{
	"token_id": "uuid",
	"starts_paragraph": true
}
```

Response:

```json
[
	{ "id": "uuid", "speaker_id": "uuid-or-null", "starts_paragraph": false },
	{ "id": "uuid", "speaker_id": "uuid-or-null", "starts_paragraph": true }
]
```

---

## Merge Segments

```
POST /segments/merge
```

Joins two adjacent segments of one transcript, in transcript order
(`docs/500_transcript_model.md` §8.7). The result keeps the first segment's id
and speaker; the second is removed. `400 SEGMENT_MERGE_INVALID` if they aren't
adjacent, are reversed, or belong to different transcripts.

Request:

```json
{
	"segment_ids": ["first-uuid", "second-uuid"]
}
```

Response:

```json
{
	"id": "first-uuid",
	"speaker_id": "uuid-or-null",
	"starts_paragraph": false
}
```

---

# 10. Transcript Tokens

Editing is single-writer (see `docs/500_transcript_model.md` §8.5): every
mutating request below locks its target row(s) for the duration of the
write, so overlapping requests serialize rather than corrupt a token, but
none of them are rejected for a stale client-side read — there is no version
field on the token response or on these requests.

Every token response (here and in transcript reads) includes
`timing_source`: `source`, `estimated` or `manual` (`docs/400_database.md`).

## Update Token

```
PATCH /tokens/{token_id}
```

Used for editing text.

Request:

```json
{
	"edited_text": "there"
}
```

---

## Delete Token

```
DELETE /tokens/{token_id}
```

Marks token as deleted.

---

## Highlight Token

```
PATCH /tokens/{token_id}/highlight
```

Toggles the pastel-orange text highlighter — a display-only flag; unlike
`edited_text`/deletion it carries no editorial meaning and never affects
search or export.

Request:

```json
{
	"is_highlighted": true
}
```

---

## Highlight Token Range

```
POST /tokens/highlight
```

Sets the highlight flag on every visible (non-deleted) token from
`start_token_id` to `end_token_id`, inclusive, in transcript order — the range
may span segments. One request for a whole selection, applied atomically:
either every token in the range changes or none does. Returns the range's
visible tokens afterwards, in order. `400 TOKEN_RANGE_INVALID` if the tokens
belong to different transcripts, or the end comes before the start. Requires
EDITOR.

Request:

```json
{
	"start_token_id": "uuid",
	"end_token_id": "uuid",
	"is_highlighted": true
}
```

---

## Set Token Timing

```
PATCH /tokens/{token_id}/timing
```

Sets a word's start and/or end time by hand, typically to the playhead
(`docs/500_transcript_model.md` §8.9). Setting one edge alone keeps the
word's duration. The word's `timing_source` becomes `manual`, and the
estimated words directly around it are re-estimated. Returns the word and
those words, in order. `400 TOKEN_TIMING_INVALID` if it would end before it
starts or neither edge is given.

Request:

```json
{
	"start_time": 12.5
}
```

---

## Merge Tokens

```
POST /tokens/merge
```

Request:

```json
{
	"tokens": [
		{ "token_id": "uuid1" },
		{ "token_id": "uuid2" }
	],
	"text": "don't"
}
```

Creates replacement token.

---

## Split Token

```
POST /tokens/{token_id}/split
```

Request:

```json
{
	"tokens": [
		{
			"text": "do"
		},
		{
			"text": "not"
		}
	]
}
```

---

## Replace Token Range

```
POST /tokens/replace
```

Replaces the visible words from `start_token_id` to `end_token_id`
(inclusive, transcript order, may span segments) with `text`, touching only
what changed (`docs/500_transcript_model.md` §8.8): unchanged words keep their
tokens and timing, same-count changes are edited in place, other changes
replace just that run. New words get `estimated` timing (§8.8, "Timing of
typed words"). Empty `text` deletes the range; a range whose words are all
deleted already takes the new words in their place. Returns the range's
visible tokens afterwards, in order. `400 TOKEN_RANGE_INVALID` if the end comes
before the start or the tokens are in different transcripts.

Request:

```json
{
	"start_token_id": "uuid",
	"end_token_id": "uuid",
	"text": "Who are you?"
}
```

Response: an array of tokens, as in `GET /transcripts/{transcript_id}`.

---

# 11. Comments

A comment anchors to either a transcript range or a document — the two
create/list route pairs below both return the same `CommentRead` shape,
whose `anchor` field is a discriminated union (`kind: "transcript" |
"document"`) so a single comments UI can render both without a type
switch at the call site. Reply and resolve are anchor-agnostic — one pair
of routes handles both.

## Create Comment

```
POST /transcripts/{transcript_id}/comments
```

Request:

```json
{
	"start_token_id": "uuid",
	"end_token_id": "uuid",
	"text": "Check this quote"
}
```

Response `anchor`:

```json
{
	"kind": "transcript",
	"transcript_id": "uuid",
	"start_token_id": "uuid",
	"end_token_id": "uuid",
	"in_time": 12.5,
	"out_time": 14.0
}
```

`in_time`/`out_time` are derived from the range's tokens on every read,
not stored, so the comment's displayed timecode follows edits to those
tokens.

---

## List Comments

```
GET /transcripts/{transcript_id}/comments
```

---

## Create Document Comment

```
POST /documents/{document_id}/comments
```

Request:

```json
{
	"clip_node_id": "client-generated uuid, or null",
	"text": "Double check this excerpt"
}
```

`clip_node_id` is set to pin the comment to a `clipBlock` node (a note on
a clip); left `null` for a comment anchored to a run of prose text, whose
real position anchor is a TipTap `comment` mark the frontend applies to
the selection after this row is created (`docs/1100_document_builder.md`
§5).

Response `anchor`:

```json
{
	"kind": "document",
	"document_id": "uuid",
	"clip_node_id": "client-generated uuid, or null",
	"excerpt": "resolved fresh from current content, or null if the anchor is gone"
}
```

`excerpt` is resolved fresh from the document's current content on every
read, like a clip block's own excerpt — never stored, and `null` if the
anchored clip node or comment mark can no longer be found (e.g. the clip
was removed from the document).

---

## List Document Comments

```
GET /documents/{document_id}/comments
```

---

## Reply To Comment

```
POST /comments/{comment_id}/replies
```

---

## Resolve Comment

```
PATCH /comments/{comment_id}
```

---

# 12. Search

## Search Project

```
GET /projects/{project_id}/search
```

Query:

```
?q=climate
```

Searches:

- transcript text
- speakers
- comments

Returns matching locations.

---

# 13. Chat

Project-scoped semantic chat search over transcripts — see
`docs/1000_semantic_search.md` for the retrieval/agent design.

## Ask

```
POST /projects/{project_id}/chat
```

Request:

```json
{
	"question": "What did the lighthouse keeper do?",
	"conversation_id": "uuid or null"
}
```

One request, no job/polling, but the response is `text/event-stream`
(server-sent events) rather than a single JSON body — the agent may run
several searches before answering, and each one is relayed live so the UI
can show what it's doing. Each event is one `data: <json>\n\n` line:

```
data: {"type": "status", "message": "Searching for \"lighthouse keeper\"…"}

data: {"type": "done", "conversation_id": "uuid", "message": {
	"id": "uuid",
	"role": "assistant",
	"content": "The keeper lit the lamp at dusk [1].",
	"citations": [
		{
			"marker": 1,
			"chunk_id": "uuid",
			"video_id": "uuid",
			"video_name": "...",
			"start_time": 12.5,
			"...": "..."
		}
	],
	"created_at": "..."
}}
```

- `status` — the agent started a search; may repeat (rarely more than once —
  see `docs/1000_semantic_search.md`'s note on `MAX_SEARCH_TOOL_CALLS`).
- `done` — the terminal success event; the turn is fully persisted by the
  time this arrives.
- `error` — the terminal failure event (`{"type": "error", "message": str}`);
  nothing was persisted for this turn.

Exactly one of `done`/`error` ends the stream. A `conversation_id` that
doesn't exist (or belongs to another project) is still a normal `404`,
raised before the stream starts.

Omit `conversation_id` to start a new conversation. A new conversation's
`title` is derived from this first question (truncated for list display) and
never changes on later turns.

---

## List Conversations

```
GET /projects/{project_id}/chat
```

Response:

```json
[
	{
		"id": "uuid",
		"title": "What did the lighthouse keeper do?",
		"created_at": "...",
		"updated_at": "..."
	}
]
```

The project's chat history, most recently active conversation first (sorted
by `updated_at`, which bumps on every turn — including continuing an older
conversation). No message bodies — used to populate a conversation-history
list the user picks from before reloading via **Get Conversation** below.

---

## Get Conversation

```
GET /projects/{project_id}/chat/{conversation_id}
```

Returns the conversation's full message history, in order — used to reload
a past conversation without re-asking (no retrieval re-run).

---

# 14. Documents

Project-scoped documents mixing prose with clip blocks — see
`docs/1100_document_builder.md`. Synchronous CRUD, like Comments — no job,
no polling.

## Create Document

```
POST /projects/{project_id}/documents
```

Request:

```json
{
	"title": "Narration draft"
}
```

Requires `editor` or above. Starts with empty `content`.

---

## List Documents

```
GET /projects/{project_id}/documents
```

Returns `{id, title, updated_at}` per document — no `content`, so the
panel's document switcher stays cheap.

---

## Get Document

```
GET /documents/{document_id}
```

Returns the full document, with every `clipBlock` node in `content`
augmented with its resolved display fields (excerpt, timecode, speaker,
thumbnail token, folder path) — resolved fresh on every call, never
persisted.

---

## Update Document

```
PATCH /documents/{document_id}
```

Request:

```json
{
	"title": "Renamed",
	"content": { "type": "doc", "content": [] }
}
```

`title`/`content` are each optional (omit to leave unchanged). Single-writer,
same locking-without-version-check semantics as Transcript Tokens (§10).

---

## Delete Document

```
DELETE /documents/{document_id}
```

---

## Resolve Clip Block

```
POST /documents/{document_id}/clip-blocks/resolve
```

Request:

```json
{
	"transcript_id": "uuid",
	"start_token_id": "uuid",
	"end_token_id": "uuid"
}
```

Resolves one clip's display fields immediately, so the editor can populate
a newly inserted node's attrs without a full document round-trip. The
named transcript MUST belong to the same project as the document, or the
response is `404` (not `403`, so cross-project transcript ids aren't
distinguishable from unknown ones).

---

# 15. Exports

## Create Export

```
POST /transcripts/{transcript_id}/exports
```

Request:

```json
{
	"format": "srt"
}
```

Response:

```json
{
	"job_id": "uuid"
}
```

---

## Get Export

```
GET /exports/{export_id}
```

An export only exists once its job has completed.

Returns the exported file location.

Use `GET /jobs/{job_id}` to track progress before completion.

---

# 16. Health

## Health Check

```
GET /health
```

Used for deployment monitoring.

Response:

```json
{
	"status": "ok"
}
```

---

# 17. Future API Extensions

The API should allow future additions:

- transcript analysis
- Resolve exports
- batch processing
- collaboration features
